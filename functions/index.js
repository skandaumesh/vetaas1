const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret, defineString } = require("firebase-functions/params");
const admin = require("firebase-admin");
const nodemailer = require("nodemailer");
const path = require("path");
const crypto = require("crypto");
const Razorpay = require("razorpay");
const { EMAIL_SUBJECT: MEMBERSHIP_EMAIL_SUBJECT, buildEmailText: buildMembershipEmailText, buildEmailHtml: buildMembershipEmailHtml } = require("./membershipEmail");
const {
  SITE_URL,
  STRICT_EMAIL,
  escapeHtml,
  formSessions,
  bookedSessions,
  sessionPrice,
  cleanTicketTypes,
  ticketTotal,
  isEventForm,
  confirmationEnabled,
  registrantEmail,
  registrantName,
  buildIcs,
  buildRegistrationEmail,
} = require("./registrationEmail");

admin.initializeApp();

const smtpPassword = defineSecret("SMTP_PASSWORD"); // v3
const razorpayKeyId = defineString("RAZORPAY_KEY_ID");
const razorpayKeySecret = defineSecret("RAZORPAY_KEY_SECRET");
const razorpayWebhookSecret = defineSecret("RAZORPAY_WEBHOOK_SECRET");

const SMTP_HOST = "smtp.hostinger.com";
const SMTP_PORT = 465;
const FROM_ADDRESS = "kirti@vetaas.in";
const FROM_NAME = "Vetaas Education Foundation";

// ---------------------------------------------------------------------------
// Abuse limits.
//
// Quizzes and free registrations are written straight from the browser, and
// each one makes this project send an email to whatever address was typed in.
// Without a cap, a script could use kirti@vetaas.in to mail strangers in bulk,
// which would get the mailbox blacklisted. Checkouts are capped the same way so
// nobody can flood Razorpay and the admin lists with abandoned orders.
//
// Each limit is a small counter document in rateLimits/, which the security
// rules keep closed to everyone; only this code (Admin SDK) touches it.
// ---------------------------------------------------------------------------

const HOUR = 3600000;
const DAY = 24 * HOUR;

const hashKey = (s) => crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 40);

/** True, and counts one use, if `key` has been used fewer than `max` times in the window. */
async function withinLimit(key, max, windowMs) {
  const db = admin.firestore();
  const ref = db.collection("rateLimits").doc(key);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    const data = snap.exists ? snap.data() : null;
    if (!data || now - data.windowStart >= windowMs) {
      tx.set(ref, { windowStart: now, count: 1 });
      return true;
    }
    if (data.count >= max) return false;
    tx.update(ref, { count: data.count + 1 });
    return true;
  });
}

/** Caps emails a visitor's action can send to one address, and in total. */
async function mayEmailVisitor(kind, email, { perAddressPerDay, totalPerHour }) {
  if (!(await withinLimit(`${kind}-total`, totalPerHour, HOUR))) return false;
  return withinLimit(`${kind}-to-${hashKey(String(email).toLowerCase())}`, perAddressPerDay, DAY);
}

/** Caps how many checkouts one visitor (and everyone together) can start. */
async function assertCheckoutAllowed(request) {
  const perVisitor = await withinLimit(`checkout-uid-${hashKey(request.auth.uid)}`, 10, HOUR);
  const overall = perVisitor && (await withinLimit("checkout-total", 400, HOUR));
  if (!perVisitor || !overall) {
    throw new HttpsError(
      "resource-exhausted",
      "Too many attempts just now. Please wait a few minutes and try again."
    );
  }
}

/** Constant-time comparison for payment signatures. */
function signatureMatches(expectedHex, given) {
  const a = Buffer.from(String(expectedHex), "utf8");
  const b = Buffer.from(String(given || ""), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Trims a free-text value from a visitor and caps its length. */
const clean = (v, max) => String(v ?? "").trim().slice(0, max);

// Replaces the deprecated "Trigger Email" extension: any doc written to the
// `mail` collection ({ to, message: { subject, text | html } }) gets sent via
// the kirti@vetaas.in Hostinger mailbox, and the doc is stamped with the result.
exports.sendMail = onDocumentCreated(
  {
    document: "mail/{id}",
    region: "us-central1",
    secrets: [smtpPassword],
    retry: false,
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const data = snap.data();
    if (!data || !data.to || !data.message || data.delivery) return;

    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: true,
      auth: { user: FROM_ADDRESS, pass: smtpPassword.value() },
    });

    // Swap remote logo URLs for embedded (CID) images so they display even
    // when the recipient's mail client blocks remote images. The full logo is
    // for white backgrounds; the round icon sits on the coloured headers.
    const LOGOS = [
      { url: "https://www.vetaas.in/logo.jpeg", file: "logo.png", cid: "vetaas-logo" },
      { url: "https://www.vetaas.in/icon.png", file: "icon.png", cid: "vetaas-icon" },
      { url: "https://www.vetaas.in/email/pin.png", file: "pin.png", cid: "vetaas-pin" },
    ];
    let html = data.message.html || undefined;
    const attachments = [];
    for (const logo of LOGOS) {
      if (!html || !html.includes(logo.url)) continue;
      html = html.split(logo.url).join(`cid:${logo.cid}`);
      attachments.push({
        filename: logo.file,
        path: path.join(__dirname, logo.file),
        cid: logo.cid,
        // Without this, mail clients list the logo as a file attachment
        // instead of just drawing it in the message.
        contentDisposition: "inline",
      });
    }

    // Storage-backed attachments. The bytes can't live on the queue document
    // (Firestore caps a document at 1MB), so they're fetched here instead.
    for (const item of data.storageAttachments ?? []) {
      try {
        const [buf] = await admin.storage().bucket().file(item.storagePath).download();
        attachments.push({ filename: item.filename, content: buf });
      } catch (err) {
        console.error(`Could not attach ${item.storagePath}:`, err.message);
      }
    }

    // Small files carried on the queue document itself — a ticket QR code
    // (shown inline via its cid) or a calendar invite. Base64, a few KB each.
    for (const item of data.inlineAttachments ?? []) {
      if (!item || !item.filename || !item.content) continue;
      attachments.push({
        filename: item.filename,
        content: Buffer.from(item.content, "base64"),
        contentType: item.contentType || undefined,
        cid: item.cid || undefined,
      });
    }

    try {
      const info = await transporter.sendMail({
        from: `"${FROM_NAME}" <${FROM_ADDRESS}>`,
        to: data.to,
        subject: data.message.subject || "",
        text: data.message.text || undefined,
        html,
        attachments,
      });
      await snap.ref.update({
        delivery: {
          state: "SUCCESS",
          messageId: info.messageId || null,
          time: admin.firestore.FieldValue.serverTimestamp(),
        },
      });
    } catch (err) {
      await snap.ref.update({
        delivery: {
          state: "ERROR",
          error: String(err && err.message ? err.message : err),
          time: admin.firestore.FieldValue.serverTimestamp(),
        },
      });
    }
  }
);

// Daily at 09:00 IST: queue an expiry-reminder email for every approved
// membership that expires within the next 3 days and hasn't been reminded.
// Writing to `mail` hands delivery to the sendMail trigger above.
// Renewal nudge goes out when a membership has 2 days or fewer left.
const REMINDER_WINDOW_DAYS = 2;

exports.sendExpiryReminders = onSchedule(
  { schedule: "every day 09:00", timeZone: "Asia/Kolkata", region: "us-central1" },
  async () => {
    const db = admin.firestore();
    const now = Date.now();
    const windowEnd = now + REMINDER_WINDOW_DAYS * 86400000;

    const snap = await db
      .collection("membershipOrders")
      .where("status", "==", "approved")
      .get();

    for (const docSnap of snap.docs) {
      const o = docSnap.data();
      if (!o.expiresAt || o.reminderSentAt || !o.email) continue;
      const exp = o.expiresAt.toMillis();
      if (exp < now || exp > windowEnd) continue;

      const dateStr = new Date(exp).toLocaleDateString("en-IN", {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "Asia/Kolkata",
      });

      await db.collection("mail").add({
        to: o.email,
        message: {
          subject: `Reminder: ${o.childName}'s Vetaas membership expires on ${dateStr}`,
          text:
            `Dear ${o.parentName},\n\n` +
            `A friendly reminder that ${o.childName}'s Vetaas membership expires on ${dateStr}.\n\n` +
            `To continue without a break, renew anytime at https://www.vetaas.in/services#membership ` +
            `or WhatsApp us at +91 89510 04160 — we'll take care of the rest.\n\n` +
            `You can check the membership any time at https://www.vetaas.in/membership ` +
            `using Membership ID ${o.membershipId ?? "-"} and this email address.\n\n` +
            `We'd love to keep seeing ${o.childName} at the studio!\n\n` +
            `Warm regards,\nVetaas Education Foundation\nwww.vetaas.in`,
        },
        orderId: docSnap.id,
        type: "reminder",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      await docSnap.ref.update({
        reminderSentAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      console.log(`Queued expiry reminder for order ${docSnap.id}`);
    }
  }
);

// Quiz results: fires when a visitor finishes a self-assessment. Emails the
// score to them and drops a lead copy to Vetaas. Delivery via the mail queue.
const QUIZ_ADMIN_EMAIL = "kirti@vetaas.in";
const LOGO_SRC = "https://www.vetaas.in/icon.png"; // swapped to CID by sendMail

// The server's own copy of each quiz's wording. A submission comes straight
// from a browser, so its quiz name, result text and section names could say
// anything — and this email goes to an address the visitor chose. Only the
// score is taken from the submission. Keep in sync with
// src/components/products/SelAssessment.tsx and ParentReflectionQuiz.tsx.
const QUIZZES = {
  "sel-assessment": {
    name: "SEL Assessment for Children",
    sections: ["Self-Awareness", "Self-Management", "Social Awareness", "Relationship Skills", "Decision-Making"],
    bands: [
      {
        min: 80,
        label: "Strongly Developing ⭐",
        blurb:
          "Your child shows strong social-emotional skills across the board. Keep nurturing these strengths with play, conversation, and encouragement.",
      },
      {
        min: 55,
        label: "Developing 🌱",
        blurb:
          "Your child is building these skills nicely, with clear strengths and a few areas that will bloom with gentle practice and support.",
      },
      {
        min: 0,
        label: "Emerging 🌼",
        blurb:
          "These skills are just beginning to grow — which is completely normal. With the right playful support, children make big leaps here.",
      },
    ],
  },
  "parent-reflection": {
    name: "In Sync: Parent Reflection",
    sections: ["Emotions", "Connection", "Everyday Parenting", "Learning"],
    bands: [
      {
        min: 80,
        label: "Deeply Attuned 💛",
        blurb:
          "You lead with warmth and empathy, and you see your child's feelings as something to understand rather than fix. Keep trusting that instinct.",
      },
      {
        min: 55,
        label: "Warm & Growing 🌱",
        blurb:
          "You're building emotionally-aware habits and already do a lot of things beautifully. A few small shifts can make those connected moments even easier.",
      },
      {
        min: 0,
        label: "Just Getting Started 🤍",
        blurb:
          "Every parent begins somewhere, and the fact that you're reflecting already says a lot. Small, gentle changes can go a long way — we'd love to walk with you.",
      },
    ],
  },
};

const pctOf = (v) => Math.min(100, Math.max(0, Math.round(Number(v) || 0)));

/**
 * The visitor's name, only when it is plainly a name: letters, spaces,
 * apostrophes and hyphens. Anything else — a link, a domain, a phone number —
 * would let this email carry someone else's message, so it's dropped.
 */
function safeName(name) {
  const n = String(name ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
  return /^[\p{L}\p{M}' -]+$/u.test(n) ? n : "";
}

exports.sendQuizResult = onDocumentCreated(
  { document: "quizSubmissions/{id}", region: "us-central1" },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const s = snap.data();
    if (!s || !s.email || s.emailedAt) return;

    const quiz = QUIZZES[s.quizId];
    const email = String(s.email).trim().toLowerCase();
    if (!quiz || !STRICT_EMAIL.test(email)) return;
    if (!(await mayEmailVisitor("quiz", email, { perAddressPerDay: 3, totalPerHour: 150 }))) {
      await snap.ref.update({ emailSkipped: "rate-limited" });
      return;
    }

    const db = admin.firestore();
    const pct = pctOf(s.percentage);
    const result =
      [...quiz.bands].sort((a, b) => b.min - a.min).find((b) => pct >= b.min) ??
      quiz.bands[quiz.bands.length - 1];
    const firstName = safeName(s.name);
    const greeting = firstName ? `Hi ${firstName},` : "Hi there,";
    // Only this quiz's own section names, each once, with a sane percentage.
    const sections = [];
    for (const sec of Array.isArray(s.sections) ? s.sections : []) {
      if (!sec || !quiz.sections.includes(sec.title)) continue;
      if (sections.some((x) => x.title === sec.title)) continue;
      sections.push({ title: sec.title, pct: pctOf(sec.pct) });
    }

    const barColor = "#7C3AED";
    const sectionRows = sections
      .map(
        (sec) => `
        <tr>
          <td style="padding:8px 0;font-size:14px;color:#374151;">${escapeHtml(sec.title)}</td>
          <td align="right" style="padding:8px 0;font-size:14px;font-weight:bold;color:#111827;width:56px;">${sec.pct}%</td>
        </tr>
        <tr><td colspan="2" style="padding:0 0 12px;">
          <div style="background:#eef0f2;border-radius:999px;height:8px;width:100%;">
            <div style="background:${barColor};border-radius:999px;height:8px;width:${Math.max(4, sec.pct)}%;"></div>
          </div>
        </td></tr>`
      )
      .join("");

    // Only ever sent to Vetaas, but still visitor-written, so escaped.
    const answers = (Array.isArray(s.answers) ? s.answers : []).slice(0, 40).map((a) => ({
      question: clean(a && a.question, 300),
      answer: clean(a && a.answer, 100),
    }));
    const answerRows = answers
      .map(
        (a) => `
        <tr>
          <td style="padding:6px 0;font-size:13px;color:#6b7280;border-bottom:1px solid #f0f0f0;">${escapeHtml(a.question)}</td>
          <td align="right" style="padding:6px 0 6px 12px;font-size:13px;color:#111827;font-weight:bold;border-bottom:1px solid #f0f0f0;white-space:nowrap;">${escapeHtml(a.answer)}</td>
        </tr>`
      )
      .join("");
    const visitorName = clean(s.name, 120);

    const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f5;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;">
        <tr>
          <td align="center" bgcolor="#7C3AED" style="background-color:#7C3AED;background-image:linear-gradient(135deg,#7C3AED 0%,#00CDBA 100%);padding:28px 24px;">
            <img src="${LOGO_SRC}" width="56" height="56" alt="Vetaas" style="border-radius:50%;display:block;margin:0 auto 10px;background:#ffffff;" />
            <h1 style="margin:0;font-size:19px;color:#ffffff;">${escapeHtml(quiz.name)}</h1>
          </td>
        </tr>
        <tr>
          <td style="padding:28px 32px;">
            <p style="margin:0 0 18px;font-size:15px;color:#374151;">${escapeHtml(greeting)}</p>
            <p style="margin:0 0 22px;font-size:15px;color:#374151;line-height:1.6;">Thank you for taking a few minutes to reflect. Here's your result:</p>

            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:14px;margin-bottom:24px;">
              <tr><td align="center" style="padding:24px;">
                <div style="font-size:44px;font-weight:800;color:${barColor};line-height:1;">${pct}%</div>
                <div style="font-size:17px;font-weight:700;color:#111827;margin-top:8px;">${escapeHtml(result.label)}</div>
                <p style="font-size:14px;color:#6b7280;line-height:1.6;margin:10px auto 0;max-width:420px;">${escapeHtml(result.blurb)}</p>
              </td></tr>
            </table>

            ${
              sections.length > 1
                ? `<p style="margin:0 0 12px;font-size:11px;letter-spacing:1px;color:#6b7280;font-weight:bold;">BREAKDOWN</p>
                   <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">${sectionRows}</table>`
                : ""
            }

            <table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:0 auto 8px;">
              <tr><td align="center" style="border-radius:999px;background:${barColor};">
                <a href="https://www.vetaas.in/services#membership" style="display:inline-block;padding:13px 30px;font-size:14px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:999px;">Explore our programs</a>
              </td></tr>
            </table>

            <p style="margin:20px 0 0;font-size:12px;color:#9ca3af;text-align:center;line-height:1.6;">
              This assessment is a gentle reflection, not a clinical diagnosis. Reply to this email anytime — we're happy to help.
            </p>
          </td>
        </tr>
        <tr>
          <td align="center" style="background:#fafafa;padding:18px;border-top:1px solid #eee;">
            <p style="margin:0;font-size:12px;color:#9ca3af;">Vetaas Education Foundation · <a href="https://www.vetaas.in" style="color:#7C3AED;text-decoration:none;">vetaas.in</a></p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

    // 1) Result email to the visitor
    await db.collection("mail").add({
      to: email,
      message: {
        subject: `Your result — ${quiz.name} (${pct}%)`,
        text:
          `${greeting}\n\nThank you for taking the ${quiz.name}.\n\n` +
          `Your result: ${pct}% — ${result.label}\n${result.blurb}\n\n` +
          (sections.length > 1
            ? sections.map((sec) => `- ${sec.title}: ${sec.pct}%`).join("\n") + "\n\n"
            : "") +
          `Explore our programs: https://www.vetaas.in/services#membership\n\n` +
          `Warm regards,\nVetaas Education Foundation\nwww.vetaas.in`,
        html,
      },
      type: "quiz-result",
      submissionId: snap.id,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // 2) Lead copy to Vetaas
    await db.collection("mail").add({
      to: QUIZ_ADMIN_EMAIL,
      message: {
        subject: `📝 ${quiz.name} completed — ${visitorName || email} (${pct}%)`,
        text:
          `A visitor completed "${quiz.name}".\n\n` +
          `Name: ${visitorName || "-"}\nEmail: ${email}\n` +
          `Score: ${pct}% — ${result.label}\n\n` +
          (sections.length > 1
            ? "Breakdown:\n" + sections.map((sec) => `- ${sec.title}: ${sec.pct}%`).join("\n") + "\n\n"
            : "") +
          "Answers:\n" +
          answers.map((a) => `- ${a.question}\n  -> ${a.answer}`).join("\n"),
        html: `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;background:#f4f4f5;padding:24px 12px;">
          <table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:14px;overflow:hidden;margin:0 auto;">
            <tr><td bgcolor="#7C3AED" style="background-color:#7C3AED;background-image:linear-gradient(135deg,#7C3AED,#00CDBA);padding:20px 24px;color:#fff;font-size:16px;font-weight:bold;">📝 New quiz lead — ${escapeHtml(quiz.name)}</td></tr>
            <tr><td style="padding:24px 28px;">
              <p style="margin:0 0 6px;font-size:14px;color:#374151;"><b>${escapeHtml(visitorName || "(no name)")}</b> &lt;<a href="mailto:${escapeHtml(email)}" style="color:#7C3AED;">${escapeHtml(email)}</a>&gt;</p>
              <p style="margin:0 0 18px;font-size:22px;color:#7C3AED;font-weight:800;">${pct}% — <span style="color:#111827;font-size:15px;">${escapeHtml(result.label)}</span></p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${answerRows}</table>
            </td></tr>
          </table></body></html>`,
      },
      type: "quiz-lead",
      submissionId: snap.id,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    await snap.ref.update({ emailedAt: admin.firestore.FieldValue.serverTimestamp() });
  }
);

// Instant admin notification: fires when a visitor submits a new membership
// order, so nobody has to poll the dashboard. Delivery via the mail queue.
const ADMIN_NOTIFY_EMAIL = "kirti@vetaas.in";

exports.notifyNewOrder = onDocumentCreated(
  { document: "membershipOrders/{id}", region: "us-central1" },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const o = snap.data();
    // Razorpay-flow orders are created in "pending" the instant checkout
    // starts, before payment completes — there's nothing to verify yet, so
    // skip this and notify from approvePaidOrder once payment is confirmed.
    // A cart checkout writes its membership line before the Razorpay order
    // exists, so it's recognised by cartOrderId; without this every started
    // (and abandoned) cart sent a "verify & approve" email.
    if (!o || o.status !== "pending" || o.razorpayOrderId || o.cartOrderId) return;

    const inr = (n) => `₹${Math.round(n || 0).toLocaleString("en-IN")}`;
    const items = (o.items || [])
      .map((i) => `- ${i.plan} membership × ${i.qty} — ${inr(i.monthly)}/month`)
      .join("\n");

    const itemRows = (o.items || [])
      .map(
        (i) => `
          <tr>
            <td style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px;color:#374151;">
              ${escapeHtml(i.plan)} membership <span style="color:#9ca3af;">× ${escapeHtml(i.qty)}</span>
            </td>
            <td align="right" style="padding:8px 0;border-bottom:1px solid #eee;font-size:14px;color:#111827;font-weight:bold;">
              ${inr(i.monthly)}/month
            </td>
          </tr>`
      )
      .join("");

    const detailRow = (label, value) => `
      <tr>
        <td style="padding:6px 0;font-size:13px;color:#6b7280;width:90px;">${label}</td>
        <td style="padding:6px 0;font-size:14px;color:#111827;font-weight:bold;">${value || "-"}</td>
      </tr>`;

    const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f5;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;">

        <tr>
          <td align="center" style="background-color:#111827;padding:28px 24px;">
            <img src="https://www.vetaas.in/icon.png" width="56" height="56" alt="Vetaas" style="border-radius:50%;display:block;margin:0 auto 10px;background:#ffffff;" />
            <h1 style="margin:0;font-size:20px;color:#ffffff;">New Membership Order 🛎️</h1>
            <p style="margin:6px 0 0;font-size:13px;color:#9ca3af;">Submitted just now on vetaas.in — pending your verification</p>
          </td>
        </tr>

        <tr>
          <td style="padding:28px 32px;">

            <p style="margin:0 0 10px;font-size:11px;letter-spacing:1px;color:#6b7280;font-weight:bold;">CUSTOMER DETAILS</p>
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
              ${detailRow("Parent", escapeHtml(o.parentName))}
              ${detailRow("Child", escapeHtml(o.childAge ? `${o.childName} (${o.childAge} yrs)` : o.childName))}
              ${o.attendees ? detailRow("Attending", escapeHtml(o.attendees)) : ""}
              ${detailRow("Email", o.email ? `<a href="mailto:${escapeHtml(o.email)}" style="color:#7C3AED;text-decoration:none;">${escapeHtml(o.email)}</a>` : "-")}
              ${detailRow("Phone", o.phone ? `<a href="tel:${escapeHtml(o.phone)}" style="color:#7C3AED;text-decoration:none;">${escapeHtml(o.phone)}</a>` : "-")}
            </table>

            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;margin-bottom:24px;">
              <tr><td style="padding:16px 20px;">
                <p style="margin:0 0 6px;font-size:11px;letter-spacing:1px;color:#6b7280;font-weight:bold;">ORDER</p>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                  ${itemRows}
                  <tr>
                    <td style="padding:10px 0 0;font-size:14px;color:#111827;font-weight:bold;">Total</td>
                    <td align="right" style="padding:10px 0 0;font-size:17px;color:#7C3AED;font-weight:bold;">${inr(o.totalMonthly)}/month</td>
                  </tr>
                </table>
              </td></tr>
            </table>

            <table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:0 auto 12px;">
              <tr>
                <td align="center" style="border-radius:999px;background:#7C3AED;">
                  <a href="https://www.vetaas.in/admin/memberships" style="display:inline-block;padding:13px 28px;font-size:14px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:999px;">Verify &amp; Approve Order</a>
                </td>
              </tr>
            </table>
            ${
              o.screenshotUrl
                ? `<p style="margin:0;font-size:13px;text-align:center;"><a href="${escapeHtml(o.screenshotUrl)}" style="color:#7C3AED;font-weight:bold;text-decoration:none;">View payment screenshot ↗</a></p>`
                : `<p style="margin:0;font-size:13px;color:#ef4444;text-align:center;font-weight:bold;">No payment screenshot attached</p>`
            }

            <p style="margin:20px 0 0;font-size:12px;color:#9ca3af;text-align:center;line-height:1.6;">
              Check that the payment landed in the UPI account before approving —
              approval sends the confirmation email to the parent automatically.
            </p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

    await admin.firestore().collection("mail").add({
      to: ADMIN_NOTIFY_EMAIL,
      message: {
        subject: `🛎️ New membership order — ${o.parentName || "Unknown"} (${inr(o.totalMonthly)}/month)`,
        text:
          `A new membership order was just submitted on vetaas.in:\n\n` +
          `Parent: ${o.parentName || "-"}\n` +
          `Child: ${o.childName || "-"}${o.childAge ? ` (${o.childAge} yrs)` : ""}\n` +
          `Attending: ${o.attendees || "-"}\n` +
          `Email: ${o.email || "-"}\n` +
          `Phone: ${o.phone || "-"}\n\n` +
          `${items}\n` +
          `Total: ${inr(o.totalMonthly)}/month\n\n` +
          `Payment screenshot: ${o.screenshotUrl || "not attached"}\n\n` +
          `Verify the payment in GPay, then approve it here:\n` +
          `https://www.vetaas.in/admin/memberships`,
        html,
      },
      type: "admin-notification",
      orderId: snap.id,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
);

// ---------------------------------------------------------------------------
// Razorpay membership checkout: automates the manual UPI-screenshot flow
// above. The client never dictates the amount — it's always recomputed here
// from this price table, which must be kept in sync with the PLANS array in
// src/components/services/MembershipSection.tsx.
// ---------------------------------------------------------------------------

const MEMBERSHIP_DAYS = 30;
const MEMBERSHIP_ID_PREFIX = "VET-";

// ⚠️⚠️ TEST PRICING — charges ₹1/₹2/₹3 instead of the real prices so live-mode
// payments can be verified cheaply. MUST be set back to false (and the
// functions redeployed) before the new checkout is exposed to real customers,
// or anyone can buy a ₹9,999 membership for ₹3.
// Keep in sync with TEST_PRICING in src/components/services/MembershipSection.tsx.
const TEST_PRICING = false;

const PLAN_PRICES = {
  curious: { name: "Curious", price: TEST_PRICING ? 1 : 2999, siblingDiscount: 0.05 },
  grow: { name: "Grow", price: TEST_PRICING ? 2 : 5999, siblingDiscount: 0.1 },
  flourish: { name: "Flourish", price: TEST_PRICING ? 3 : 9999, siblingDiscount: 0.2 },
};

const planTotal = (plan, qty) => plan.price + (qty - 1) * plan.price * (1 - plan.siblingDiscount);

// The next ID after the highest one issued, e.g. VET-0007. Called inside the
// approval transaction, so two orders paid at the same moment can't both be
// given the same number.
function nextMembershipIdFrom(snap) {
  let highest = 0;
  snap.forEach((d) => {
    const id = d.data().membershipId;
    if (typeof id === "string" && id.startsWith(MEMBERSHIP_ID_PREFIX)) {
      const n = parseInt(id.slice(MEMBERSHIP_ID_PREFIX.length), 10);
      if (Number.isFinite(n) && n > highest) highest = n;
    }
  });
  return `${MEMBERSHIP_ID_PREFIX}${String(highest + 1).padStart(4, "0")}`;
}

function validityRange(startMs, endMs) {
  const start = new Date(startMs);
  const end = new Date(endMs);
  const d = (x) => x.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  const sameYear = start.getFullYear() === end.getFullYear();
  return sameYear
    ? `${d(start)} – ${d(end)} ${end.getFullYear()}`
    : `${d(start)} ${start.getFullYear()} – ${d(end)} ${end.getFullYear()}`;
}

// Marks a pending order paid & approved, assigns a membership ID, and queues
// the parent confirmation + admin notification emails. Called from both the
// client-verify callable and the webhook below — idempotent (checks
// status === "approved" first) since either path can fire for the same order.
async function approvePaidOrder(db, orderId) {
  const ref = db.collection("membershipOrders").doc(orderId);
  const nowMs = Date.now();
  const expiresAtMs = nowMs + MEMBERSHIP_DAYS * 86400000;

  // The browser's verify call and Razorpay's webhook often land together.
  // Claiming the order and picking its ID in one transaction means only one
  // of them approves it, so the parent gets one welcome email and one ID.
  const claimed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const order = snap.data();
    if (order.status === "approved") return null;
    const membershipId =
      order.membershipId ||
      nextMembershipIdFrom(await tx.get(db.collection("membershipOrders").select("membershipId")));
    tx.update(ref, {
      status: "approved",
      approvedAt: admin.firestore.FieldValue.serverTimestamp(),
      expiresAt: admin.firestore.Timestamp.fromMillis(expiresAtMs),
      membershipId,
    });
    return { order, membershipId };
  });
  if (!claimed) return;
  const { order, membershipId } = claimed;

  const validity = validityRange(nowMs, expiresAtMs);
  const emailOrder = {
    parentName: order.parentName,
    childName: order.childName,
    email: order.email,
    items: order.items,
    totalMonthly: order.totalMonthly,
    membershipId,
    validity,
  };

  await db.collection("mail").add({
    to: order.email,
    message: {
      subject: MEMBERSHIP_EMAIL_SUBJECT,
      text: buildMembershipEmailText(emailOrder),
      html: buildMembershipEmailHtml(emailOrder),
    },
    orderId,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  const inr = (n) => `₹${Math.round(n || 0).toLocaleString("en-IN")}`;
  await db.collection("mail").add({
    to: "kirti@vetaas.in",
    message: {
      subject: `✅ Payment received — ${order.parentName || "Unknown"} (${inr(order.totalMonthly)}/month)`,
      text:
        `A membership order was paid and auto-approved via Razorpay:\n\n` +
        `Membership ID: ${membershipId}\n` +
        `Parent: ${order.parentName || "-"}\n` +
        `Child: ${order.childName || "-"}\n` +
        `Plan: ${(order.items || []).map((i) => `${i.plan} × ${i.qty}`).join(", ")}\n` +
        `Total: ${inr(order.totalMonthly)}/month\n` +
        `Validity: ${validity}\n\n` +
        `No action needed — the confirmation email was sent automatically.\n` +
        `https://www.vetaas.in/admin/memberships`,
    },
    type: "payment-confirmed",
    orderId,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

exports.createMembershipOrder = onCall(
  { region: "us-central1", secrets: [razorpayKeySecret] },
  async (request) => {
    // The site signs every visitor in anonymously (see src/lib/firebase.ts), so
    // requiring auth costs real users nothing but stops anonymous scripts from
    // spam-creating orders against the Razorpay account.
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Please reload the page and try again.");
    }

    const data = request.data || {};
    const items = Array.isArray(data.items) ? data.items.slice(0, 10) : [];
    if (items.length === 0) throw new HttpsError("invalid-argument", "Cart is empty.");
    const parentName = clean(data.parentName, 120);
    const childName = clean(data.childName, 120);
    const email = clean(data.email, 200).toLowerCase();
    const phone = clean(data.phone, 30);
    const attendees = clean(data.attendees, 20);
    if (!parentName || !childName || !email || !phone || !attendees) {
      throw new HttpsError("invalid-argument", "Missing required fields.");
    }
    if (!STRICT_EMAIL.test(email)) {
      throw new HttpsError("invalid-argument", "Invalid email.");
    }
    await assertCheckoutAllowed(request);

    const orderItems = [];
    let totalMonthly = 0;
    for (const raw of items) {
      const plan = PLAN_PRICES[raw.planId];
      const qty = Math.max(1, Math.min(20, parseInt(raw.qty, 10) || 0));
      if (!plan) throw new HttpsError("invalid-argument", "Invalid cart item.");
      const monthly = Math.round(planTotal(plan, qty));
      orderItems.push({ plan: plan.name, pricePerMonth: plan.price, qty, monthly });
      totalMonthly += monthly;
    }
    totalMonthly = Math.round(totalMonthly);
    if (totalMonthly <= 0) throw new HttpsError("invalid-argument", "Invalid total.");

    const db = admin.firestore();
    const orderRef = db.collection("membershipOrders").doc();

    const razorpay = new Razorpay({
      key_id: razorpayKeyId.value(),
      key_secret: razorpayKeySecret.value(),
    });
    const rzpOrder = await razorpay.orders.create({
      amount: totalMonthly * 100, // paise
      currency: "INR",
      receipt: orderRef.id,
      notes: { parentName, childName },
    });

    await orderRef.set({
      items: orderItems,
      totalMonthly,
      parentName,
      childName,
      childAge: clean(data.childAge, 10),
      attendees,
      email,
      phone,
      razorpayOrderId: rzpOrder.id,
      status: "pending",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return {
      firestoreOrderId: orderRef.id,
      razorpayOrderId: rzpOrder.id,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency,
      keyId: razorpayKeyId.value(),
    };
  }
);

exports.verifyMembershipPayment = onCall(
  { region: "us-central1", secrets: [razorpayKeySecret] },
  async (request) => {
    const { firestoreOrderId, razorpay_order_id, razorpay_payment_id, razorpay_signature } =
      request.data || {};
    if (!firestoreOrderId || !razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      throw new HttpsError("invalid-argument", "Missing payment details.");
    }

    const expected = crypto
      .createHmac("sha256", razorpayKeySecret.value())
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");
    if (!signatureMatches(expected, razorpay_signature)) {
      throw new HttpsError("permission-denied", "Payment signature mismatch.");
    }

    const db = admin.firestore();
    const snap = await db.collection("membershipOrders").doc(firestoreOrderId).get();
    if (!snap.exists || snap.data().razorpayOrderId !== razorpay_order_id) {
      throw new HttpsError("not-found", "Order not found.");
    }

    await approvePaidOrder(db, firestoreOrderId);
    return { ok: true };
  }
);

// Authoritative payment confirmation — Razorpay calls this directly, so it
// fires even if the parent closes the tab right after paying (before the
// callable above would run). approvePaidOrder() is idempotent, so whichever
// of the two paths arrives first does the work; the other is a no-op.
exports.razorpayWebhook = onRequest(
  // The key secret is for looking up a payer's email when a paid event form
  // didn't ask for one.
  { region: "us-central1", secrets: [razorpayWebhookSecret, razorpayKeySecret] },
  async (req, res) => {
    if (!req.rawBody) {
      res.status(400).send("Missing body");
      return;
    }
    const signature = req.headers["x-razorpay-signature"];
    const expected = crypto
      .createHmac("sha256", razorpayWebhookSecret.value())
      .update(req.rawBody)
      .digest("hex");
    if (!signature || !signatureMatches(expected, signature)) {
      res.status(400).send("Invalid signature");
      return;
    }

    const event = req.body || {};
    if (event.event === "payment.captured") {
      const payment = event.payload && event.payload.payment && event.payload.payment.entity;
      const razorpayOrderId = payment && payment.order_id;
      if (razorpayOrderId) {
        const db = admin.firestore();
        const cart = await db
          .collection("orders")
          .where("razorpayOrderId", "==", razorpayOrderId)
          .limit(1)
          .get();
        if (!cart.empty) {
          // A cart order fulfils its own membership line, so return
          // before the membershipOrders lookup below claims it too.
          await fulfilCartOrder(db, cart.docs[0].id, payment.id);
          res.status(200).send("ok");
          return;
        }
        const snap = await db
          .collection("membershipOrders")
          .where("razorpayOrderId", "==", razorpayOrderId)
          .limit(1)
          .get();
        if (!snap.empty) {
          await approvePaidOrder(db, snap.docs[0].id);
        } else {
          // Not a membership — it may be a paid event registration.
          const reg = await db
            .collection("formResponses")
            .where("razorpayOrderId", "==", razorpayOrderId)
            .limit(1)
            .get();
          if (!reg.empty) {
            await markRegistrationPaid(db, reg.docs[0].id, payment.id, payment);
          }
        }
      }
    }
    res.status(200).send("ok");
  }
);

// ---------------------------------------------------------------------------
// Analytics: reads the site's GA4 property through the Data API and hands a
// small, pre-aggregated summary to the admin dashboard.
//
// Auth uses the function's own service account (Application Default
// Credentials) — no key file is stored anywhere. That account must be granted
// Viewer on the GA4 property; see GA4_PROPERTY_ID below.
// ---------------------------------------------------------------------------

const { BetaAnalyticsDataClient } = require("@google-analytics/data");

// Numeric GA4 property id (NOT the G-XXXXXXX measurement id).
// GA4 Admin -> Property Settings -> Property ID.
const ga4PropertyId = defineString("GA4_PROPERTY_ID");

let analyticsClient;
function getAnalyticsClient() {
  if (!analyticsClient) analyticsClient = new BetaAnalyticsDataClient();
  return analyticsClient;
}

const ADMIN_EMAILS = ["kirti.vetaas@gmail.com", "skandaumesh82@gmail.com"];

function assertAdmin(request) {
  const email = request.auth && request.auth.token && request.auth.token.email;
  if (!email || !ADMIN_EMAILS.includes(email.toLowerCase())) {
    throw new HttpsError("permission-denied", "Admins only.");
  }
}

exports.getSiteAnalytics = onCall(
  { region: "us-central1", timeoutSeconds: 60 },
  async (request) => {
    assertAdmin(request);

    const propertyId = ga4PropertyId.value();
    if (!propertyId) {
      throw new HttpsError(
        "failed-precondition",
        "GA4_PROPERTY_ID is not configured yet."
      );
    }

    const days = Math.min(365, Math.max(1, parseInt(request.data?.days, 10) || 28));
    const property = `properties/${propertyId}`;
    const dateRanges = [{ startDate: `${days}daysAgo`, endDate: "today" }];
    const client = getAnalyticsClient();

    try {
      const [totals, timeseries, pages, sources, countries, cities, hours] = await Promise.all([
        // Headline numbers
        client.runReport({
          property,
          dateRanges,
          metrics: [
            { name: "activeUsers" },
            { name: "sessions" },
            { name: "screenPageViews" },
            { name: "averageSessionDuration" },
          ],
        }),
        // Visitors per day, for the chart
        client.runReport({
          property,
          dateRanges,
          dimensions: [{ name: "date" }],
          metrics: [{ name: "activeUsers" }],
          orderBys: [{ dimension: { dimensionName: "date" } }],
        }),
        // Most-viewed pages. /admin is filtered out here too, not just at
        // collection time, so views recorded before that fix don't skew this.
        client.runReport({
          property,
          dateRanges,
          dimensions: [{ name: "pagePath" }],
          metrics: [
            { name: "screenPageViews" },
            { name: "userEngagementDuration" },
            { name: "activeUsers" },
          ],
          dimensionFilter: {
            notExpression: {
              filter: {
                fieldName: "pagePath",
                stringFilter: { matchType: "BEGINS_WITH", value: "/admin" },
              },
            },
          },
          orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }],
          limit: 10,
        }),
        // Where visitors came from
        client.runReport({
          property,
          dateRanges,
          dimensions: [{ name: "sessionDefaultChannelGroup" }],
          metrics: [{ name: "sessions" }],
          orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
          limit: 8,
        }),
        // Countries
        client.runReport({
          property,
          dateRanges,
          dimensions: [{ name: "country" }, { name: "countryId" }],
          metrics: [{ name: "activeUsers" }],
          orderBys: [{ metric: { metricName: "activeUsers" }, desc: true }],
          limit: 8,
        }),
        // Cities — more useful than country for a Bangalore-based studio
        client.runReport({
          property,
          dateRanges,
          dimensions: [{ name: "city" }],
          metrics: [{ name: "activeUsers" }],
          orderBys: [{ metric: { metricName: "activeUsers" }, desc: true }],
          limit: 8,
        }),
        // Hour of day, aggregated across the whole range, so the dashboard can
        // show when the site is actually busy. "hour" is 00-23 in the GA4
        // property's own timezone (IST here), not UTC.
        client.runReport({
          property,
          dateRanges,
          dimensions: [{ name: "hour" }],
          metrics: [{ name: "sessions" }],
          orderBys: [{ dimension: { dimensionName: "hour" } }],
          limit: 24,
        }),
      ]);

      const row = totals[0].rows?.[0];
      const num = (i) => Number(row?.metricValues?.[i]?.value ?? 0);

      return {
        totals: {
          users: num(0),
          sessions: num(1),
          pageViews: num(2),
          avgSessionSeconds: Math.round(num(3)),
        },
        // "20260828" -> "2026-08-28"
        timeseries: (timeseries[0].rows ?? []).map((r) => {
          const d = r.dimensionValues[0].value;
          return {
            date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`,
            users: Number(r.metricValues[0].value ?? 0),
          };
        }),
        pages: (pages[0].rows ?? []).map((r) => {
          const engagementSeconds = Number(r.metricValues[1].value ?? 0);
          const users = Number(r.metricValues[2].value ?? 0);
          return {
            path: r.dimensionValues[0].value,
            views: Number(r.metricValues[0].value ?? 0),
            // Matches GA4's "average engagement time per active user": total
            // time engaged on the page divided by the people who saw it.
            avgSeconds: users ? Math.round(engagementSeconds / users) : 0,
          };
        }),
        sources: (sources[0].rows ?? []).map((r) => ({
          channel: r.dimensionValues[0].value,
          sessions: Number(r.metricValues[0].value ?? 0),
        })),
        countries: (countries[0].rows ?? []).map((r) => ({
          country: r.dimensionValues[0].value,
          // ISO code, so the dashboard can show a flag
          code: r.dimensionValues[1].value,
          users: Number(r.metricValues[0].value ?? 0),
        })),
        cities: (cities[0].rows ?? []).map((r) => ({
          city: r.dimensionValues[0].value,
          users: Number(r.metricValues[0].value ?? 0),
        })),
        // Sparse: GA4 omits hours with no traffic, so the client fills 0-23.
        hours: (hours[0].rows ?? []).map((r) => ({
          hour: Number(r.dimensionValues[0].value),
          sessions: Number(r.metricValues[0].value ?? 0),
        })),
        days,
      };
    } catch (err) {
      console.error("GA4 query failed:", err);
      // Surfaced verbatim in the dashboard — usually a permissions or
      // property-id problem, and the message says which.
      throw new HttpsError("internal", String(err && err.message ? err.message : err));
    }
  }
);


// ---------------------------------------------------------------------------
// Event poster images: move base64 data URLs out of Firestore into Cloud
// Storage, so visitors fetch cached CDN files instead of downloading every
// poster as document data.
//
// URLs use Firebase's download-token format rather than storage.googleapis.com
// — this bucket doesn't serve objects publicly via object ACLs, so the plain
// GCS URL renders as a broken image.
//
// Safe to re-run: it also repairs documents left holding an unusable
// storage.googleapis.com URL from the first version of this migration.
// ---------------------------------------------------------------------------

function downloadUrlFor(bucket, file, token) {
  return (
    `https://firebasestorage.googleapis.com/v0/b/${bucket.name}` +
    `/o/${encodeURIComponent(file.name)}?alt=media&token=${token}`
  );
}

async function publishAndUrl(bucket, file, contentType) {
  const token = crypto.randomUUID();
  await file.setMetadata({
    contentType,
    // Posters are immutable once uploaded — let browsers and the CDN keep them.
    cacheControl: "public, max-age=31536000, immutable",
    metadata: { firebaseStorageDownloadTokens: token },
  });
  return downloadUrlFor(bucket, file, token);
}

exports.migrateEventImages = onCall(
  { region: "us-central1", timeoutSeconds: 540, memory: "512MiB" },
  async (request) => {
    assertAdmin(request);

    const db = admin.firestore();
    const bucket = admin.storage().bucket();
    const snap = await db.collection("events").get();

    let migrated = 0;
    let repaired = 0;
    let skipped = 0;
    let bytesFreed = 0;
    const failures = [];

    for (const docSnap of snap.docs) {
      const image = docSnap.data().image;
      if (typeof image !== "string" || !image) {
        skipped++;
        continue;
      }

      try {
        // Case 1: still embedded as base64 — upload it.
        if (image.startsWith("data:")) {
          const match = image.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
          if (!match) {
            failures.push({ id: docSnap.id, error: "Unrecognised data URL" });
            continue;
          }
          const contentType = match[1];
          const buffer = Buffer.from(match[2], "base64");
          const ext = contentType.split("/")[1].replace("jpeg", "jpg");
          const file = bucket.file(`eventImages/${docSnap.id}.${ext}`);

          await file.save(buffer, { contentType, resumable: false });
          const url = await publishAndUrl(bucket, file, contentType);
          await docSnap.ref.update({ image: url });

          migrated++;
          bytesFreed += image.length;
          continue;
        }

        // Case 2: already uploaded, but pointing at a URL this bucket won't
        // serve. The file is there — just mint a working URL for it.
        if (image.includes("storage.googleapis.com")) {
          const [files] = await bucket.getFiles({ prefix: `eventImages/${docSnap.id}.` });
          if (files.length === 0) {
            failures.push({ id: docSnap.id, error: "Uploaded file not found" });
            continue;
          }
          const file = files[0];
          const [meta] = await file.getMetadata();
          const url = await publishAndUrl(bucket, file, meta.contentType || "image/jpeg");
          await docSnap.ref.update({ image: url });
          repaired++;
          continue;
        }

        skipped++;
      } catch (err) {
        failures.push({
          id: docSnap.id,
          error: String(err && err.message ? err.message : err),
        });
      }
    }

    return {
      migrated,
      repaired,
      skipped,
      failures,
      approxKbFreed: Math.round(bytesFreed / 1024),
    };
  }
);

// ---------------------------------------------------------------------------
// Public membership status lookup.
//
// membershipOrders is admin-only in the security rules, so members can't read
// their own record directly — this is the one narrow, server-controlled way in.
//
// Both the membership ID and the matching email are required. IDs run
// sequentially (VET-0001, VET-0002...), so an ID on its own would let anyone
// walk the whole member list. Only a minimal set of fields is returned.
// ---------------------------------------------------------------------------

exports.checkMembership = onCall(
  { region: "us-central1" },
  async (request) => {
    const membershipId = String(request.data?.membershipId ?? "").trim().toUpperCase();
    const email = String(request.data?.email ?? "").trim().toLowerCase();

    if (!membershipId || !email) {
      throw new HttpsError("invalid-argument", "Membership ID and email are both required.");
    }

    // Same response whether the ID doesn't exist or the email doesn't match,
    // so this can't be used to discover which IDs are real.
    const notFound = { found: false };
    if (!/^VET-\d{1,6}$/.test(membershipId)) return notFound;

    // IDs run in sequence, so cap the guessing: a handful of tries per ID (no
    // one can work through emails against one member) and a ceiling overall.
    const allowed =
      (await withinLimit(`member-check-${hashKey(membershipId)}`, 10, HOUR)) &&
      (await withinLimit("member-check-total", 600, HOUR));
    if (!allowed) {
      throw new HttpsError("resource-exhausted", "Too many checks just now. Please try again in an hour.");
    }

    const db = admin.firestore();
    const snap = await db
      .collection("membershipOrders")
      .where("membershipId", "==", membershipId)
      .limit(1)
      .get();

    if (snap.empty) return notFound;

    const order = snap.docs[0].data();
    if (String(order.email ?? "").trim().toLowerCase() !== email) return notFound;
    if (order.status !== "approved") return notFound;

    const expiresAtMs = order.expiresAt ? order.expiresAt.toMillis() : null;
    const daysLeft =
      expiresAtMs === null ? null : Math.ceil((expiresAtMs - Date.now()) / 86400000);

    return {
      found: true,
      membershipId,
      // First name only — enough to confirm it's the right record without
      // handing back the full details we hold.
      childName: String(order.childName ?? "").split(" ")[0],
      plan: (order.items ?? []).map((i) => `${i.plan}${i.qty > 1 ? ` x${i.qty}` : ""}`).join(", "),
      expiresAt: expiresAtMs,
      daysLeft,
      active: daysLeft !== null && daysLeft >= 0,
    };
  }
);


// ---------------------------------------------------------------------------
// Paid event registrations.
//
// Some forms are free and some charge a per-event amount the admin sets in the
// builder. The price is read from the form document server-side, so the
// browser can never dictate what a registration costs. Free forms don't come
// through here at all — they write straight to Firestore under the rules.
// ---------------------------------------------------------------------------

// Idempotent: both the browser's verify call and the webhook can land, and
// whichever arrives second must be a no-op. Only the call that actually flips
// the registration to paid sends the confirmation email.
async function markRegistrationPaid(db, responseId, paymentId, payment) {
  const ref = db.collection("formResponses").doc(responseId);
  const flipped = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    if (snap.data().paymentStatus === "paid") return false;
    const update = {
      paymentStatus: "paid",
      razorpayPaymentId: paymentId || null,
      paidAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    // Razorpay's checkout collects an email and phone, which covers event
    // forms that never asked for them.
    if (payment && payment.email) update.payerEmail = String(payment.email).trim().toLowerCase().slice(0, 200);
    if (payment && payment.contact) update.payerPhone = String(payment.contact).slice(0, 30);
    tx.update(ref, update);
    return true;
  });
  if (!flipped) return;

  try {
    await sendRegistrationConfirmation(db, responseId);
  } catch (err) {
    console.error(`Confirmation email failed for registration ${responseId}:`, err);
  }
}

// ---------------------------------------------------------------------------
// Tickets and confirmation emails.
//
// Every event registration gets tickets/{token}: a 256-bit random id that the
// ticket page reads and the check-in scanner looks up. The QR code on the
// ticket is simply its link.
// ---------------------------------------------------------------------------

const TICKET_TOKEN_RE = /^[a-f0-9]{64}$/;
const newTicketToken = () => crypto.randomBytes(32).toString("hex");

/** Creates or refreshes the ticket for a registration and returns its token. */
async function ensureTicket(db, responseRef, response, sessions, tickets) {
  let token = TICKET_TOKEN_RE.test(response.ticketToken || "") ? response.ticketToken : null;
  if (token) {
    const existing = await db.collection("tickets").doc(token).get();
    // A token already tied to another registration is never shared.
    if (existing.exists && existing.data().responseId !== responseRef.id) token = null;
  }
  if (!token) {
    token = newTicketToken();
    await responseRef.update({ ticketToken: token });
  }

  const confirmed = response.paymentStatus ? response.paymentStatus === "paid" : true;
  await db
    .collection("tickets")
    .doc(token)
    .set(
      {
        responseId: responseRef.id,
        formId: response.formId,
        name: registrantName(response.answers),
        status: confirmed ? "confirmed" : "pending",
        amount: Number(response.amount) || 0,
        // Multi-session events: the ticket page lists what was booked.
        ...(sessions && sessions.length ? { sessions } : {}),
        // Ticket types: what was booked and how many people it's for.
        ...(tickets && tickets.length
          ? { tickets, attendees: tickets.reduce((n, t) => n + t.qty, 0) }
          : {}),
      },
      { merge: true }
    );
  return token;
}

/**
 * Issues the ticket (for events) and queues the confirmation email.
 * `force` is the admin's "Send email" button: it sends even when automatic
 * emails are off for the form, or one was already sent.
 */
async function sendRegistrationConfirmation(db, responseId, { force = false } = {}) {
  const ref = db.collection("formResponses").doc(responseId);
  const snap = await ref.get();
  if (!snap.exists) return { sent: false, reason: "not-found" };
  const response = snap.data();

  const formSnap = await db.collection("forms").doc(response.formId).get();
  if (!formSnap.exists) return { sent: false, reason: "form-missing" };
  const form = formSnap.data();

  if (response.paymentStatus && response.paymentStatus !== "paid") {
    return { sent: false, reason: "unpaid" };
  }

  // A multi-session event: the sessions booked, with dates and times taken
  // from the form rather than from what the browser wrote.
  const sessions = formSessions(form).length > 1 ? bookedSessions(form, response) : null;
  // Ticket types: how many of each, by id, with names from the form.
  const tickets =
    cleanTicketTypes(form.ticketTypes).length && Array.isArray(response.tickets) && response.tickets.length
      ? ticketTotal(
          form.ticketTypes,
          Object.fromEntries(response.tickets.map((t) => [String(t && t.id), Number(t && t.qty)]))
        ).lines
      : null;
  // A free booking was written by the browser as ids and counts only; store
  // the form's names with them, so every admin view shows what was booked.
  if (tickets) {
    await ref.update({ tickets, attendees: tickets.reduce((n, t) => n + t.qty, 0) });
  }
  const token = isEventForm(form) ? await ensureTicket(db, ref, response, sessions, tickets) : null;
  if (!force && !confirmationEnabled(form)) return { sent: false, reason: "disabled", ticketToken: token };
  if (!force && response.confirmationSentAt) return { sent: false, reason: "already-sent", ticketToken: token };

  let email = registrantEmail(response.answers) || String(response.payerEmail || "").trim().toLowerCase();
  if (!email && response.razorpayPaymentId) {
    // Paid before payer details were stored: ask Razorpay.
    try {
      const razorpay = new Razorpay({ key_id: razorpayKeyId.value(), key_secret: razorpayKeySecret.value() });
      const payment = await razorpay.payments.fetch(response.razorpayPaymentId);
      if (payment && payment.email) {
        email = String(payment.email).trim().toLowerCase();
        await ref.update({
          payerEmail: email,
          ...(payment.contact ? { payerPhone: String(payment.contact).slice(0, 30) } : {}),
        });
      }
    } catch (err) {
      console.error(`Could not read payer email for ${responseId}:`, err.message);
    }
  }
  if (!STRICT_EMAIL.test(email)) {
    await ref.update({ confirmationError: "no-email" });
    return { sent: false, reason: "no-email", ticketToken: token };
  }

  // A free registration is written by the visitor's own browser, so this
  // address is whatever they typed. It's capped like the quiz email; anyone
  // held back shows on the responses page as still needing an email, where
  // the admin can send it by hand (force skips this).
  if (!force && !response.paymentStatus) {
    const ok = await mayEmailVisitor("registration", email, { perAddressPerDay: 10, totalPerHour: 300 });
    if (!ok) {
      await ref.update({ confirmationError: "rate-limited" });
      return { sent: false, reason: "rate-limited", ticketToken: token };
    }
  }

  const ticketUrl = token ? `${SITE_URL}/ticket/${token}` : "";
  const inlineAttachments = [];
  if (ticketUrl) {
    // The QR code stays on the ticket page, behind the "My Ticket" button, so
    // the email itself is plain text and two links.
    const ics = buildIcs(form, {
      uid: responseId,
      ticketUrl,
      eventUrl: `${SITE_URL}/forms/${response.formId}`,
      sessions,
    });
    if (ics) {
      inlineAttachments.push({
        filename: "event.ics",
        content: Buffer.from(ics, "utf8").toString("base64"),
        contentType: "text/calendar; charset=utf-8; method=PUBLISH",
      });
    }
  }

  const { subject, html, text } = buildRegistrationEmail({
    form,
    formId: response.formId,
    ticketUrl,
    amountPaid: response.paymentStatus === "paid" ? Number(response.amount) || 0 : 0,
    sessions,
    tickets,
  });

  await db.collection("mail").add({
    to: email,
    message: { subject, html, text },
    inlineAttachments,
    type: "registration-confirmation",
    responseId,
    formId: response.formId,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  await ref.update({
    confirmationSentAt: admin.firestore.FieldValue.serverTimestamp(),
    confirmationTo: email,
    confirmationError: admin.firestore.FieldValue.delete(),
  });
  return { sent: true, email, ticketToken: token };
}

exports.createEventRegistration = onCall(
  { region: "us-central1", secrets: [razorpayKeySecret] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Please reload the page and try again.");
    }

    const data = request.data || {};
    const formId = String(data.formId || "").trim();
    // Firestore ids only — a slash would reach into a different path.
    if (!/^[A-Za-z0-9_-]{1,60}$/.test(formId)) throw new HttpsError("invalid-argument", "Missing form.");

    const db = admin.firestore();
    const formSnap = await db.collection("forms").doc(formId).get();
    if (!formSnap.exists) throw new HttpsError("not-found", "This form doesn't exist.");

    const form = formSnap.data();
    if (form.status === "closed") {
      throw new HttpsError("failed-precondition", "This form is no longer accepting responses.");
    }

    // The amount comes from Firestore, never from the request.
    const price = Math.round(Number(form.price) || 0);
    const types = cleanTicketTypes(form.ticketTypes);
    if (price <= 0 && !types.some((t) => t.price > 0)) {
      throw new HttpsError("failed-precondition", "This form is free — no payment needed.");
    }

    // Ticket types (one-date events): only how many of each comes from the
    // browser; names and prices are the form's own.
    let booked = null;
    if (types.length) {
      const counts = data.tickets && typeof data.tickets === "object" && !Array.isArray(data.tickets) ? data.tickets : {};
      booked = ticketTotal(types, counts);
      if (booked.problem) throw new HttpsError("invalid-argument", booked.problem);
    }

    // An event that runs on several dates is booked by session, at the
    // form's price for each. Only the session ids come from the browser; each
    // must be one of the form's own sessions and still to come. A form with
    // ticket types is a one-date event, so it never gets here.
    const allSessions = types.length ? [] : formSessions(form);
    let chosen = [];
    if (allSessions.length > 1) {
      const ids = Array.isArray(data.sessionIds)
        ? [...new Set(data.sessionIds.map((v) => String(v)))].slice(0, 100)
        : [];
      const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
      chosen = allSessions.filter((s) => ids.includes(s.id) && s.date >= today);
      if (chosen.length === 0) {
        throw new HttpsError("invalid-argument", "Please choose at least one session.");
      }
      if (chosen.length !== ids.length) {
        throw new HttpsError(
          "failed-precondition",
          "One of the sessions you picked is no longer available. Please refresh the page and choose again."
        );
      }
    }
    // Booking several sessions may have a set price on the form (e.g. 2 for
    // ₹350) or a percentage off (e.g. 10% for 2+); otherwise it's the
    // per-session price times the count.
    const pricing = booked
      ? { regular: booked.total, total: booked.total, bundled: false, percent: 0 }
      : chosen.length
        ? sessionPrice(price, chosen.length, form.bundlePrices, form.sessionDiscounts)
        : { regular: price, total: price, bundled: false, percent: 0 };
    if (pricing.total < 0 || pricing.total > 500000) {
      throw new HttpsError("failed-precondition", "Ticket price is out of range.");
    }

    // Rebuild the answers from the form definition so the stored labels always
    // match the real questions, whatever the client sent.
    const submitted = data.answers && typeof data.answers === "object" ? data.answers : {};
    const fields = Array.isArray(form.fields) ? form.fields : [];
    const answers = fields.map((field) => {
      const raw = submitted[field.id];
      let value;
      if (Array.isArray(raw)) {
        value = raw.map((v) => String(v).slice(0, 500)).slice(0, 50);
      } else if (raw && typeof raw === "object") {
        // Grid answer: row -> column(s). Only the form's own rows are kept, so
        // a crafted payload can't write arbitrary keys onto the document.
        value = {};
        for (const row of Array.isArray(field.rows) ? field.rows : []) {
          if (!row) continue;
          const cell = raw[row];
          if (Array.isArray(cell)) {
            value[row] = cell.map((c) => String(c).slice(0, 200)).slice(0, 50);
          } else if (cell !== undefined && cell !== null) {
            value[row] = String(cell).slice(0, 200);
          }
        }
      } else {
        value = String(raw ?? "").slice(0, 5000);
      }
      return { fieldId: field.id, label: String(field.label || ""), value };
    });

    const missing = fields.find((field) => {
      if (!field.required) return false;
      const value = answers.find((a) => a.fieldId === field.id).value;
      if (Array.isArray(value)) return value.length === 0;
      if (value && typeof value === "object") {
        // A required grid needs every row answered.
        const rows = Array.isArray(field.rows) ? field.rows.filter(Boolean) : [];
        return rows.some((r) => {
          const cell = value[r];
          if (cell === undefined) return true;
          return Array.isArray(cell) ? cell.length === 0 : String(cell).trim().length === 0;
        });
      }
      return String(value).trim().length === 0;
    });
    if (missing) {
      throw new HttpsError("invalid-argument", "Please answer all required questions.");
    }
    await assertCheckoutAllowed(request);

    const total = pricing.total;
    const listPrice = pricing.regular;

    const responseRef = db.collection("formResponses").doc();
    const ticketToken = isEventForm(form) ? newTicketToken() : null;
    const bookingFields = {
      ...(chosen.length ? { sessions: chosen } : {}),
      ...(booked ? { tickets: booked.lines, attendees: booked.people } : {}),
      ...(total !== listPrice ? { regularPrice: listPrice } : {}),
      ...(pricing.percent ? { discountPercent: pricing.percent } : {}),
    };

    // Only free tickets chosen on a form that also sells paid ones: nothing
    // to pay, so it's registered straight away and confirmed like any free
    // registration (onFormResponseCreated issues the ticket and email).
    // Anything else that comes to nothing is a misconfigured price, refused.
    if (total < 1 && !booked) {
      throw new HttpsError("failed-precondition", "Ticket price is out of range.");
    }
    if (total === 0) {
      await responseRef.set({
        formId,
        formTitle: String(form.title || ""),
        answers,
        amount: 0,
        ...bookingFields,
        ...(ticketToken ? { ticketToken } : {}),
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return { free: true, ticketToken, responseId: responseRef.id };
    }

    const razorpay = new Razorpay({
      key_id: razorpayKeyId.value(),
      key_secret: razorpayKeySecret.value(),
    });
    const rzpOrder = await razorpay.orders.create({
      amount: total * 100, // paise
      currency: "INR",
      receipt: responseRef.id,
      notes: {
        formId,
        formTitle: String(form.title || "").slice(0, 100),
        ...(chosen.length ? { sessions: chosen.map((s) => s.date).join(", ").slice(0, 250) } : {}),
      },
    });

    await responseRef.set({
      formId,
      formTitle: String(form.title || ""),
      answers,
      amount: total,
      ...bookingFields,
      paymentStatus: "pending",
      razorpayOrderId: rzpOrder.id,
      ...(ticketToken ? { ticketToken } : {}),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // The ticket exists from the start so its link works the moment payment
    // clears; until then it shows as awaiting payment and won't check in.
    if (ticketToken) {
      await db.collection("tickets").doc(ticketToken).set({
        responseId: responseRef.id,
        formId,
        name: registrantName(answers),
        status: "pending",
        amount: total,
        ...(chosen.length ? { sessions: chosen } : {}),
        ...(booked ? { tickets: booked.lines, attendees: booked.people } : {}),
      });
    }

    return {
      ticketToken,
      responseId: responseRef.id,
      razorpayOrderId: rzpOrder.id,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency,
      keyId: razorpayKeyId.value(),
    };
  }
);

exports.verifyEventPayment = onCall(
  { region: "us-central1", secrets: [razorpayKeySecret] },
  async (request) => {
    const data = request.data || {};
    const responseId = String(data.responseId || "");
    const orderId = String(data.razorpay_order_id || "");
    const paymentId = String(data.razorpay_payment_id || "");
    const signature = String(data.razorpay_signature || "");
    if (!responseId || !orderId || !paymentId || !signature) {
      throw new HttpsError("invalid-argument", "Missing payment details.");
    }

    const expected = crypto
      .createHmac("sha256", razorpayKeySecret.value())
      .update(`${orderId}|${paymentId}`)
      .digest("hex");
    if (!signatureMatches(expected, signature)) {
      throw new HttpsError("permission-denied", "Payment could not be verified.");
    }

    const db = admin.firestore();
    const snap = await db.collection("formResponses").doc(responseId).get();
    if (!snap.exists) throw new HttpsError("not-found", "Registration not found.");
    // The signature proves the order was paid; this proves it's *this* order.
    if (snap.data().razorpayOrderId !== orderId) {
      throw new HttpsError("permission-denied", "Payment does not match this registration.");
    }

    await markRegistrationPaid(db, responseId, paymentId);
    return { ok: true, ticketToken: snap.data().ticketToken || null };
  }
);


// Free registrations are written straight to Firestore by the browser, so
// their ticket and email are issued here. Paid ones carry a paymentStatus and
// are confirmed by markRegistrationPaid once the money clears.
exports.onFormResponseCreated = onDocumentCreated(
  { document: "formResponses/{id}", region: "us-central1", retry: false },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const data = snap.data();
    if (!data || data.paymentStatus) return;
    try {
      await sendRegistrationConfirmation(admin.firestore(), snap.id);
    } catch (err) {
      console.error(`Confirmation failed for response ${snap.id}:`, err);
    }
  }
);

// Admin "Send email" / "Resend" on the responses page — also how people who
// registered before confirmation emails existed get their tickets.
exports.sendRegistrationEmail = onCall(
  { region: "us-central1", secrets: [razorpayKeySecret] },
  async (request) => {
    assertAdmin(request);
    const responseId = String((request.data || {}).responseId || "");
    if (!responseId) throw new HttpsError("invalid-argument", "Missing response.");
    return sendRegistrationConfirmation(admin.firestore(), responseId, { force: true });
  }
);

// ---------------------------------------------------------------------------
// Unified cart: membership plans, paid downloads and free worksheets in one
// order and one payment.
//
// Prices live here, never in the browser — the client sends ids and quantities
// and the amount is recomputed from this catalog before the Razorpay order is
// created.
//
// Free worksheets are public files, so they're delivered as plain links. Paid
// downloads must NOT sit in /public or the link could be guessed without
// paying; they're kept in Cloud Storage and delivered as short-lived signed
// URLs generated after payment clears.
// ---------------------------------------------------------------------------

const DOWNLOAD_LINK_HOURS = 72;

const DIGITAL_PRODUCTS = {
  "conversation-7day": {
    name: "7 Days of Conversation Cards",
    price: 99,
    // Upload the deck here before selling it — see fulfilment below, which
    // reports a missing file rather than emailing a broken link.
    storagePaths: ["products/conversation-cards-days-1-7.pdf"],
  },
  "worksheet-kindness-journal": {
    name: "My Kindness Journal",
    price: 49,
    storagePaths: ["products/worksheets/kindness-journal.pdf"],
  },
  "worksheet-seasons-diary": {
    name: "Seasons' Diary",
    price: 49,
    storagePaths: ["products/worksheets/seasons-diary.pdf"],
  },
  "worksheet-garden-seasons": {
    name: "My Garden & Seasons Colouring",
    price: 49,
    storagePaths: ["products/worksheets/seasons-diary-2.pdf"],
  },
  "worksheet-animals-match": {
    name: "Match Animals with Their Food",
    price: 49,
    storagePaths: ["products/worksheets/animals-match.pdf"],
  },
};

/**
 * Rebuilds the cart from the catalog. Anything the client sends that isn't a
 * known id is rejected outright rather than silently dropped, so a tampered
 * cart fails loudly instead of checking out at the wrong price.
 */
function priceCart(rawItems) {
  const membership = [];
  const digital = [];
  let total = 0;

  for (const raw of rawItems) {
    const qty = Math.max(1, Math.min(20, parseInt(raw.qty, 10) || 1));

    if (raw.kind === "membership") {
      const plan = PLAN_PRICES[raw.id];
      if (!plan) throw new HttpsError("invalid-argument", "Unknown plan.");
      const monthly = Math.round(planTotal(plan, qty));
      membership.push({ plan: plan.name, planId: raw.id, pricePerMonth: plan.price, qty, monthly });
      total += monthly;
      continue;
    }

    if (raw.kind === "product") {
      const product = DIGITAL_PRODUCTS[raw.id];
      if (!product) throw new HttpsError("invalid-argument", "Unknown product.");
      // The same download twice would charge twice for one file.
      if (digital.some((d) => d.id === raw.id)) continue;
      // Downloads are per-household, so quantity never multiplies the price.
      const line = Math.round(product.price);
      digital.push({ id: raw.id, name: product.name, price: line });
      total += line;
      continue;
    }

    throw new HttpsError("invalid-argument", "Unknown cart item.");
  }

  if (membership.length === 0 && digital.length === 0) {
    throw new HttpsError("invalid-argument", "Cart is empty.");
  }
  return { membership, digital, total: Math.round(total) };
}

// Mail servers reject oversized messages, and base64 inflates a file by about
// a third. Past this the order falls back to links rather than bouncing.
const MAX_ATTACH_BYTES = 15 * 1024 * 1024;

/**
 * Resolves each purchased product to the file that should be attached. Returns
 * the attachment list, anything that couldn't be found, and the total size so
 * the caller can decide whether the message is deliverable.
 */
async function attachmentsFor(digital) {
  const bucket = admin.storage().bucket();
  const attachments = [];
  const missing = [];
  let bytes = 0;

  for (const item of digital) {
    const product = DIGITAL_PRODUCTS[item.id];
    if (!product) continue;

    for (const storagePath of product.storagePaths ?? []) {
      const file = bucket.file(storagePath);
      const [exists] = await file.exists();
      if (!exists) {
        console.error(`Missing product file for ${item.id}: ${storagePath}`);
        missing.push({ name: product.name, path: storagePath });
        continue;
      }
      const [meta] = await file.getMetadata();
      bytes += Number(meta.size) || 0;
      attachments.push({
        filename: storagePath.split("/").pop(),
        storagePath,
        name: product.name,
      });
    }
  }

  return { attachments, missing, bytes };
}

/** Only used when the attachments would be too large to email. */
async function fallbackLinks(attachments) {
  const bucket = admin.storage().bucket();
  const expires = Date.now() + DOWNLOAD_LINK_HOURS * 3600000;
  const links = [];
  for (const a of attachments) {
    const file = bucket.file(a.storagePath);
    let url;
    try {
      [url] = await file.getSignedUrl({ action: "read", expires });
    } catch (err) {
      console.error("Signed URL failed, falling back to a download token:", err.message);
      const token = crypto.randomUUID();
      const [meta] = await file.getMetadata();
      await file.setMetadata({
        metadata: { ...(meta.metadata || {}), firebaseStorageDownloadTokens: token },
      });
      url = downloadUrlFor(bucket, file, token);
    }
    links.push({ name: a.name, url });
  }
  return links;
}

function buildDownloadsHtml({ name, attachments, links, tooBig }) {
  const rows = tooBig
    ? links
        .map(
          (l) =>
            '<tr><td style="padding:7px 0;font-size:14px;color:#374151;">' +
            l.name +
            ' &mdash; <a href="' + l.url + '" style="color:#7C3AED;font-weight:bold;text-decoration:none;">Download</a>' +
            '</td></tr>'
        )
        .join("")
    : attachments
        .map(
          (a) =>
            '<tr><td style="padding:7px 0;font-size:14px;color:#374151;">' +
            '<span style="color:#00CDBA;font-weight:bold;">&#10003;</span> ' + a.name +
            '</td></tr>'
        )
        .join("");

  const note = tooBig
    ? "These files were too large to attach, so they're linked above. Please save them to your device &mdash; the links are time-limited."
    : "Your files are attached to this email. Save them to your device so you always have them.";

  return (
    '<div style="margin:0;padding:24px 12px;background:#faf9f6;font-family:Segoe UI,Helvetica,Arial,sans-serif;">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:18px;overflow:hidden;border:1px solid #eee;">' +
        '<tr><td style="padding:32px 32px 8px;text-align:center;">' +
          '<img src="https://www.vetaas.in/logo.jpeg" width="97" height="104" alt="Vetaas" style="display:block;margin:0 auto 14px;border-radius:10px;" />' +
          '<p style="margin:0;font-size:20px;font-weight:bold;color:#111827;">Your downloads</p>' +
        '</td></tr>' +
        '<tr><td style="padding:16px 32px 0;">' +
          '<p style="margin:0 0 14px;font-size:15px;color:#374151;">Hi ' + escapeHtml(name || "there") + ',</p>' +
          '<p style="margin:0 0 16px;font-size:15px;color:#374151;">Thank you for your order.</p>' +
          '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;">' + rows + '</table>' +
          '<p style="margin:0 0 24px;font-size:13px;color:#6b7280;line-height:1.6;">' + note + '</p>' +
        '</td></tr>' +
        '<tr><td style="padding:18px 32px 28px;border-top:1px solid #f1f1f1;text-align:center;">' +
          '<p style="margin:0;font-size:13px;color:#9ca3af;">Vetaas Education Foundation</p>' +
          '<a href="https://www.vetaas.in" style="font-size:13px;color:#9ca3af;text-decoration:none;">www.vetaas.in</a>' +
        '</td></tr>' +
      '</table>' +
    '</div>'
  );
}

/**
 * Idempotent, like the membership and event-registration paths: the browser's
 * verify call and the webhook can both land, and whichever is second does
 * nothing.
 */
async function fulfilCartOrder(db, orderId, paymentId) {
  const ref = db.collection("orders").doc(orderId);
  const claimed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const order = snap.data();
    if (order.status === "paid") return null;
    tx.update(ref, {
      status: "paid",
      razorpayPaymentId: paymentId || null,
      paidAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return order;
  });
  if (!claimed) return;

  // Membership is issued through the existing, proven path so admin listing,
  // membership IDs, expiry and the welcome email all behave identically.
  if (claimed.membershipOrderId) {
    await approvePaidOrder(db, claimed.membershipOrderId);
  }

  const digital = claimed.digital ?? [];
  if (digital.length === 0) return;

  const { attachments, missing, bytes } = await attachmentsFor(digital);

  if (attachments.length > 0) {
    const tooBig = bytes > MAX_ATTACH_BYTES;
    const links = tooBig ? await fallbackLinks(attachments) : [];
    const listed = attachments.map((a) => "• " + a.name).join("\n");
    const linked = links.map((l) => l.name + "\n" + l.url).join("\n\n");

    await db.collection("mail").add({
      to: claimed.email,
      message: {
        subject: "Your Vetaas downloads",
        text:
          "Hi " + (claimed.name || "there") + ",\n\n" +
          "Thank you! Your " +
          (attachments.length === 1 ? "worksheet is" : "worksheets are") +
          (tooBig
            ? " too large to attach, so here " +
              (links.length === 1 ? "is the link" : "are the links") +
              ":\n\n" + linked +
              "\n\nPlease save the files to your device — these links are time-limited."
            : " attached to this email:\n\n" + listed) +
          "\n\nWarm regards,\nVetaas Education Foundation\nwww.vetaas.in",
        html: buildDownloadsHtml({ name: claimed.name, attachments, links, tooBig }),
      },
      // Fetched from Storage by sendMail; PDF bytes can't live on this document.
      storageAttachments: tooBig
        ? []
        : attachments.map(({ filename, storagePath }) => ({ filename, storagePath })),
      orderId,
      type: "downloads",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }

  if (missing.length > 0) {
    // Tell the customer too. Without this, someone whose whole order is a
    // product we can't serve pays and then hears nothing at all.
    await db.collection("mail").add({
      to: claimed.email,
      message: {
        subject: "About your Vetaas order",
        text:
          "Hi " + (claimed.name || "there") + ",\n\n" +
          "Thank you for your order. " +
          missing.map((m) => m.name).join(", ") +
          (missing.length === 1 ? " is" : " are") +
          " being prepared and we'll email " +
          (missing.length === 1 ? "it" : "them") +
          " to you shortly — usually within one working day.\n\n" +
          "Sorry for the wait, and do reply to this email if you'd like an update.\n\n" +
          "Warm regards,\nVetaas Education Foundation\nwww.vetaas.in",
      },
      orderId,
      type: "downloads-pending",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    await db.collection("mail").add({
      to: "kirti@vetaas.in",
      message: {
        subject: "⚠️ Paid order " + orderId + " has missing files",
        text:
          "An order was paid but these files aren't in Cloud Storage yet:\n\n" +
          missing.map((m) => m.name + " — expected at " + m.path).join("\n") +
          "\n\nThe customer (" + claimed.email + ") has not received them. " +
          "Upload the files and email them manually.",
      },
      orderId,
      type: "fulfilment-error",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
}

exports.createCartOrder = onCall(
  { region: "us-central1", secrets: [razorpayKeySecret] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Please reload the page and try again.");
    }

    const data = request.data || {};
    const items = Array.isArray(data.items) ? data.items.slice(0, 20) : [];
    if (items.length === 0) throw new HttpsError("invalid-argument", "Cart is empty.");

    const name = clean(data.name, 120);
    const email = clean(data.email, 200).toLowerCase();
    const phone = clean(data.phone, 30);
    if (!name || !email) throw new HttpsError("invalid-argument", "Name and email are required.");
    if (!STRICT_EMAIL.test(email)) throw new HttpsError("invalid-argument", "Invalid email.");

    const { membership, digital, total } = priceCart(items);
    await assertCheckoutAllowed(request);

    // Membership needs the child's details for the welcome email and the
    // admin list, so require them only when a plan is actually in the cart.
    const childName = clean(data.childName, 120);
    if (membership.length > 0 && (!childName || !phone)) {
      throw new HttpsError(
        "invalid-argument",
        "Child's name and phone number are required for a membership."
      );
    }

    const db = admin.firestore();
    const orderRef = db.collection("orders").doc();

    let membershipOrderId = null;
    if (membership.length > 0) {
      const membershipRef = db.collection("membershipOrders").doc();
      membershipOrderId = membershipRef.id;
      await membershipRef.set({
        items: membership.map(({ plan, pricePerMonth, qty, monthly }) => ({
          plan,
          pricePerMonth,
          qty,
          monthly,
        })),
        totalMonthly: membership.reduce((sum, m) => sum + m.monthly, 0),
        parentName: name,
        childName,
        childAge: clean(data.childAge, 10),
        attendees: clean(data.attendees || membership.reduce((n, m) => n + m.qty, 0), 20),
        email,
        phone,
        status: "pending",
        cartOrderId: orderRef.id,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }

    // A cart of only free worksheets skips Razorpay entirely.
    if (total <= 0) {
      await orderRef.set({
        name,
        email,
        phone,
        membership,
        digital,
        total: 0,
        membershipOrderId,
        status: "pending",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      await fulfilCartOrder(db, orderRef.id, null);
      return { orderId: orderRef.id, free: true, amount: 0 };
    }

    const razorpay = new Razorpay({
      key_id: razorpayKeyId.value(),
      key_secret: razorpayKeySecret.value(),
    });
    const rzpOrder = await razorpay.orders.create({
      amount: total * 100, // paise
      currency: "INR",
      receipt: orderRef.id,
      notes: { name, email },
    });

    await orderRef.set({
      name,
      email,
      phone,
      membership,
      digital,
      total,
      membershipOrderId,
      razorpayOrderId: rzpOrder.id,
      status: "pending",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    if (membershipOrderId) {
      await db
        .collection("membershipOrders")
        .doc(membershipOrderId)
        .update({ razorpayOrderId: rzpOrder.id });
    }

    return {
      orderId: orderRef.id,
      free: false,
      razorpayOrderId: rzpOrder.id,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency,
      keyId: razorpayKeyId.value(),
    };
  }
);

exports.verifyCartPayment = onCall(
  { region: "us-central1", secrets: [razorpayKeySecret] },
  async (request) => {
    const data = request.data || {};
    const orderId = String(data.orderId || "");
    const rzpOrderId = String(data.razorpay_order_id || "");
    const paymentId = String(data.razorpay_payment_id || "");
    const signature = String(data.razorpay_signature || "");
    if (!orderId || !rzpOrderId || !paymentId || !signature) {
      throw new HttpsError("invalid-argument", "Missing payment details.");
    }

    const expected = crypto
      .createHmac("sha256", razorpayKeySecret.value())
      .update(`${rzpOrderId}|${paymentId}`)
      .digest("hex");
    if (!signatureMatches(expected, signature)) {
      throw new HttpsError("permission-denied", "Payment could not be verified.");
    }

    const db = admin.firestore();
    const snap = await db.collection("orders").doc(orderId).get();
    if (!snap.exists) throw new HttpsError("not-found", "Order not found.");
    if (snap.data().razorpayOrderId !== rzpOrderId) {
      throw new HttpsError("permission-denied", "Payment does not match this order.");
    }

    await fulfilCartOrder(db, orderId, paymentId);
    return { ok: true };
  }
);
