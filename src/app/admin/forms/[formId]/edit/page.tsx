"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import {
  addDoc,
  collection,
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  updateDoc,
  where,
} from "firebase/firestore";
import { getDownloadURL, ref as storageRef, uploadBytes } from "firebase/storage";
import { db, storage } from "@/lib/firebase";
import { useAdminAuth } from "@/components/admin/AdminGate";
import ImageCropper from "@/components/admin/ImageCropper";
import {
  FIELD_TYPE_GROUPS,
  FIELD_TYPE_LABELS,
  GRID_FIELD_TYPES,
  OPTION_FIELD_TYPES,
  cleanBundles,
  cleanDiscounts,
  cleanTicketTypes,
  emptyField,
  formSessions,
  newFieldId,
  sanitizeField,
  sessionPrice,
  withType,
  type FieldType,
  type FormDoc,
  type FormField,
  type FormSession,
  type SessionBundle,
  type SessionDiscount,
  type TicketType,
} from "@/lib/forms";
import { formAsksForEmail } from "@/lib/tickets";
import {
  ArrowLeft,
  CalendarCheck,
  CalendarPlus,
  ChevronDown,
  ChevronUp,
  Check,
  Crop,
  ImageUp,
  Loader2,
  Mail,
  Plus,
  Trash2,
  X,
} from "lucide-react";

/** Unsaved work, kept per form on this device. */
const draftKey = (formId: string) => "formDraft:" + formId;
const copiedKey = (formId: string) => "formJustCopied:" + formId;

/** The last time a draft was kept, as "4:08 pm". */
const atTime = (ms: number) =>
  new Date(ms).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });

/** The list-shaped settings a question can have. */
type ListKey = "options" | "rows" | "columns";

/** The public registration link, as events point to it. */
const formUrl = (formId: string) => `https://www.vetaas.in/forms/${formId}`;

/** "14:30" → "2:30 PM", the way the Events page writes times. */
function to12h(t: string): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t.trim());
  if (!m) return "";
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]} ${h >= 12 ? "PM" : "AM"}`;
}

/**
 * What an Events-page entry takes from its registration form. The form is
 * where these are typed; the event only ever copies them.
 */
function eventDetailsFrom(
  form: { title: string; eventDate: string; eventStart: string; eventEnd: string; location: string; mapUrl: string },
  formId: string,
  sessions: FormSession[]
) {
  const date = form.eventDate.trim();
  const start = to12h(form.eventStart);
  const end = to12h(form.eventEnd);
  const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  // A run of sessions shows on the Events page as one event spanning them all.
  const last = sessions.length > 1 ? sessions[sessions.length - 1].date : "";
  return {
    title: form.title.trim() || "Untitled event",
    date,
    ...(last ? { endDate: last } : {}),
    timeSlot: start && end ? `${start} - ${end}` : start,
    location: form.location.trim(),
    mapUrl: /^https:\/\/\S+$/i.test(form.mapUrl.trim()) ? form.mapUrl.trim() : "",
    registrationUrl: formUrl(formId),
    status: (last || date) && (last || date) < today ? "completed" : "upcoming",
    formId,
  };
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The builder's typed set prices ({ "2": "350" }) as the stored shape. */
const bundlesFrom = (typed: Record<string, string>): SessionBundle[] =>
  Object.entries(typed)
    .filter(([, price]) => String(price).trim() !== "")
    .map(([sessions, price]) => ({ sessions: Number(sessions), price: Number(price) }));

/** A ticket type as the builder holds it: numbers kept as typed. */
type TypedTicket = { id: string; name: string; price: string; description: string; min: string };

const typedTicket = (t: TicketType): TypedTicket => ({
  id: t.id,
  name: t.name,
  price: String(t.price),
  description: t.description ?? "",
  min: String(t.min ?? 1),
});

/** The builder's typed ticket types as the stored shape. */
const ticketsFrom = (typed: TypedTicket[]): TicketType[] =>
  typed.map((t) => ({
    id: t.id,
    name: t.name,
    price: t.price.trim() === "" ? NaN : Number(t.price),
    description: t.description,
    min: Number(t.min) || 1,
  }));

/** The builder's typed percentage rules as the stored shape. */
const discountsFrom = (typed: { minSessions: string; percent: string }[]): SessionDiscount[] =>
  typed.map((d) => ({ minSessions: Number(d.minSessions), percent: Number(d.percent) }));

/** "2026-12-06" plus a week, for the next session's starting guess. */
function weekAfter(date: string): string {
  if (!ISO_DAY.test(date)) return "";
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 7);
  return d.toISOString().slice(0, 10);
}

export default function EditFormPage() {
  const { user } = useAdminAuth();
  const router = useRouter();
  const params = useParams();
  const formId = params.formId as string;

  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [fields, setFields] = useState<FormField[]>([]);
  const [logoUrl, setLogoUrl] = useState("");
  const [uploadingLogo, setUploadingLogo] = useState(false);
  // Covers are square, so the picture is cropped here before it's uploaded.
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [originalCover, setOriginalCover] = useState<File | null>(null);
  const [limitOneResponse, setLimitOneResponse] = useState(false);
  // Optional event details, shown on the public page above the form.
  const [eventDate, setEventDate] = useState("");
  const [eventStart, setEventStart] = useState("");
  const [eventEnd, setEventEnd] = useState("");
  // The date/start/end above are the first session. An event that runs more
  // than once lists its other dates here; "main" is the id a one-date form's
  // session has always had, so older registrations keep pointing at it.
  const [firstSessionId, setFirstSessionId] = useState("main");
  const [moreSessions, setMoreSessions] = useState<FormSession[]>([]);
  // A set price for booking 2, 3… sessions, by count — kept as typed until saved.
  const [bundlePrices, setBundlePrices] = useState<Record<string, string>>({});
  // Or a percentage off for booking several: "2 or more sessions, 10% off".
  const [sessionDiscounts, setSessionDiscounts] = useState<{ minSessions: string; percent: string }[]>([]);
  // Which of the two a paid series uses. Only that one is saved.
  const [priceMode, setPriceMode] = useState<"set" | "percent">("set");
  // One-date events: named tickets with their own price — kept as typed until saved.
  const [ticketTypes, setTicketTypes] = useState<TypedTicket[]>([]);
  const [location, setLocation] = useState("");
  const [locationNote, setLocationNote] = useState("");
  const [hostName, setHostName] = useState("");
  const [ctaLabel, setCtaLabel] = useState("");
  const [price, setPrice] = useState("");
  const [mapUrl, setMapUrl] = useState("");
  // null follows the default: on for events, off for plain forms.
  const [confirmationEmail, setConfirmationEmail] = useState<boolean | null>(null);
  const [emailSubject, setEmailSubject] = useState("");
  const [emailMessage, setEmailMessage] = useState("");
  // Set when this form was made with Duplicate, so the copy explains itself.
  const [isCopy, setIsCopy] = useState(false);
  // When unsaved work was found on this device and put back.
  const [restoredAt, setRestoredAt] = useState<number | null>(null);
  // The Events-page entry made from this form, kept in step on every save.
  const [linkedEventId, setLinkedEventId] = useState("");
  // An event that already points at this form but was made before linking
  // existed — offered for linking so it isn't added a second time.
  const [matchingEvent, setMatchingEvent] = useState<{ id: string; title: string } | null>(null);
  const [eventBusy, setEventBusy] = useState(false);
  const [eventNotice, setEventNotice] = useState("");
  // The cover as last saved. A linked event's poster follows the cover only
  // while it is still that cover, so a poster uploaded on the Events page stays.
  const savedLogo = useRef("");
  /** What Firestore holds, as JSON, to tell edited from saved. */
  const savedJson = useRef("");

  // Everything the builder is holding, in one object: this is what gets kept
  // on the device and compared against the saved version.
  const working = useMemo(
    () => ({
      title,
      description,
      fields,
      logoUrl,
      limitOneResponse,
      eventDate,
      eventStart,
      eventEnd,
      firstSessionId,
      moreSessions,
      bundlePrices,
      sessionDiscounts,
      priceMode,
      ticketTypes,
      location,
      locationNote,
      hostName,
      ctaLabel,
      price,
      mapUrl,
      confirmationEmail,
      emailSubject,
      emailMessage,
    }),
    [
      title,
      description,
      fields,
      logoUrl,
      limitOneResponse,
      eventDate,
      eventStart,
      eventEnd,
      firstSessionId,
      moreSessions,
      bundlePrices,
      sessionDiscounts,
      priceMode,
      ticketTypes,
      location,
      locationNote,
      hostName,
      ctaLabel,
      price,
      mapUrl,
      confirmationEmail,
      emailSubject,
      emailMessage,
    ]
  );
  type Working = typeof working;

  const apply = useCallback((w: Working) => {
    setTitle(w.title);
    setDescription(w.description);
    setFields(w.fields);
    setLogoUrl(w.logoUrl);
    setLimitOneResponse(w.limitOneResponse);
    setEventDate(w.eventDate);
    setEventStart(w.eventStart);
    setEventEnd(w.eventEnd);
    setFirstSessionId(w.firstSessionId ?? "main");
    setMoreSessions(w.moreSessions ?? []);
    setBundlePrices(w.bundlePrices ?? {});
    setSessionDiscounts(w.sessionDiscounts ?? []);
    setPriceMode(w.priceMode ?? "set");
    setTicketTypes(w.ticketTypes ?? []);
    setLocation(w.location);
    setLocationNote(w.locationNote);
    setHostName(w.hostName);
    setCtaLabel(w.ctaLabel);
    setPrice(w.price);
    setMapUrl(w.mapUrl);
    setConfirmationEmail(w.confirmationEmail);
    setEmailSubject(w.emailSubject);
    setEmailMessage(w.emailMessage);
  }, []);

  const unsaved = !loading && !notFound && JSON.stringify(working) !== savedJson.current;

  /** Every session with a date, earliest first — the first row and the extra ones together. */
  const sessionsOf = (w: Working): FormSession[] =>
    [
      { id: w.firstSessionId, date: w.eventDate.trim(), start: w.eventStart.trim(), end: w.eventEnd.trim() },
      ...w.moreSessions.map((s) => ({
        id: s.id,
        date: s.date.trim(),
        start: (s.start ?? "").trim(),
        end: (s.end ?? "").trim(),
      })),
    ]
      .filter((s) => ISO_DAY.test(s.date))
      .sort((a, b) => a.date.localeCompare(b.date) || (a.start ?? "").localeCompare(b.start ?? ""));

  /**
   * The builder's state as it will be saved: sessions in date order with the
   * earliest in the first row, and rows left without a date dropped.
   */
  const normalized = (w: Working): Working => {
    const all = sessionsOf(w);
    // Set prices and percentage rules only mean something on a paid event
    // with several sessions. Only the chosen kind is kept, tidied the same
    // way the server reads it, so nothing hidden can change a price.
    const paidSeries = all.length > 1 && Number(w.price) > 0;
    const bundlePrices: Record<string, string> = {};
    if (paidSeries && w.priceMode === "set") {
      for (const b of cleanBundles(bundlesFrom(w.bundlePrices))) {
        if (b.sessions <= all.length) bundlePrices[String(b.sessions)] = String(b.price);
      }
    }
    const sessionDiscounts =
      paidSeries && w.priceMode === "percent"
        ? cleanDiscounts(discountsFrom(w.sessionDiscounts)).map((d) => ({
            minSessions: String(d.minSessions),
            percent: String(d.percent),
          }))
        : [];
    // Ticket types are for one-date events; a series is priced by session.
    const ticketTypes = all.length > 1 ? [] : cleanTicketTypes(ticketsFrom(w.ticketTypes)).map(typedTicket);
    if (all.length === 0) return { ...w, moreSessions: [], bundlePrices, sessionDiscounts, ticketTypes };
    const [first, ...rest] = all;
    return {
      ...w,
      bundlePrices,
      sessionDiscounts,
      ticketTypes,
      eventDate: first.date,
      eventStart: first.start ?? "",
      eventEnd: first.end ?? "",
      firstSessionId: first.id,
      moreSessions: rest,
    };
  };

  const addSession = () => {
    const rows = [{ date: eventDate, start: eventStart, end: eventEnd }, ...moreSessions];
    const last = rows[rows.length - 1];
    setMoreSessions((prev) => [
      ...prev,
      { id: newFieldId(), date: weekAfter(last.date), start: last.start ?? "", end: last.end ?? "" },
    ]);
  };

  const updateSession = (index: number, patch: Partial<FormSession>) =>
    setMoreSessions((prev) => prev.map((s, i) => (i === index ? { ...s, ...patch } : s)));

  const removeSession = (index: number) =>
    setMoreSessions((prev) => prev.filter((_, i) => i !== index));

  const setBundlePrice = (count: number, value: string) =>
    setBundlePrices((prev) => ({ ...prev, [String(count)]: value }));

  const addDiscount = () =>
    setSessionDiscounts((prev) => {
      if (prev.length === 0) return [{ minSessions: "2", percent: "10" }];
      const lastMin = Number(prev[prev.length - 1].minSessions) || 1;
      return [...prev, { minSessions: String(lastMin + 1), percent: "" }];
    });

  const updateDiscount = (index: number, patch: Partial<{ minSessions: string; percent: string }>) =>
    setSessionDiscounts((prev) => prev.map((d, i) => (i === index ? { ...d, ...patch } : d)));

  const removeDiscount = (index: number) =>
    setSessionDiscounts((prev) => prev.filter((_, i) => i !== index));

  // The first ticket type starts from the form's single price, so switching
  // to ticket types doesn't lose what was typed.
  const addTicketType = () =>
    setTicketTypes((prev) => [
      ...prev,
      prev.length === 0
        ? { id: newFieldId(), name: "Solo", price: price || "", description: "", min: "1" }
        : { id: newFieldId(), name: "", price: "", description: "", min: "1" },
    ]);

  const updateTicketType = (index: number, patch: Partial<TypedTicket>) =>
    setTicketTypes((prev) => prev.map((t, i) => (i === index ? { ...t, ...patch } : t)));

  const removeTicketType = (index: number) =>
    setTicketTypes((prev) => prev.filter((_, i) => i !== index));

  useEffect(() => {
    if (!user) return;
    (async () => {
      setLoading(true);
      try {
        const snap = await getDoc(doc(db, "forms", formId));
        if (!snap.exists()) {
          setNotFound(true);
          return;
        }
        const data = snap.data() as FormDoc;
        const sessions = formSessions(data);
        const fromDoc: Working = {
          title: data.title ?? "",
          description: data.description ?? "",
          fields: data.fields ?? [],
          logoUrl: data.logoUrl ?? "",
          limitOneResponse: data.limitOneResponse ?? false,
          eventDate: data.eventDate ?? "",
          eventStart: data.eventStart ?? "",
          eventEnd: data.eventEnd ?? "",
          firstSessionId: sessions[0]?.id ?? "main",
          moreSessions: sessions.slice(1),
          bundlePrices: Object.fromEntries(
            cleanBundles(data.bundlePrices).map((b) => [String(b.sessions), String(b.price)])
          ),
          sessionDiscounts: cleanDiscounts(data.sessionDiscounts).map((d) => ({
            minSessions: String(d.minSessions),
            percent: String(d.percent),
          })),
          // A form saved with percentage rules opens on them; otherwise set prices.
          priceMode: cleanDiscounts(data.sessionDiscounts).length > 0 ? "percent" : "set",
          ticketTypes: cleanTicketTypes(data.ticketTypes).map(typedTicket),
          location: data.location ?? "",
          locationNote: data.locationNote ?? "",
          hostName: data.hostName ?? "",
          ctaLabel: data.ctaLabel ?? "",
          price: data.price ? String(data.price) : "",
          mapUrl: data.mapUrl ?? "",
          confirmationEmail:
            typeof data.confirmationEmail === "boolean" ? data.confirmationEmail : null,
          emailSubject: data.emailSubject ?? "",
          emailMessage: data.emailMessage ?? "",
        };
        savedJson.current = JSON.stringify(fromDoc);
        savedLogo.current = data.logoUrl ?? "";

        // Its Events-page entry, if it has one that still exists. Otherwise,
        // an event made earlier by hand that already links here.
        try {
          let linked = "";
          if (data.eventId) {
            const ev = await getDoc(doc(db, "events", data.eventId));
            if (ev.exists()) linked = ev.id;
          }
          setLinkedEventId(linked);
          if (!linked) {
            const match = await getDocs(
              query(
                collection(db, "events"),
                where("registrationUrl", "in", [formUrl(formId), formUrl(formId).replace("://www.", "://")]),
                limit(1)
              )
            );
            const first = match.docs[0];
            setMatchingEvent(first ? { id: first.id, title: String(first.data().title ?? "") } : null);
          }
        } catch (err) {
          console.error("Could not check the Events page:", err);
        }

        // Work left behind by a closed tab, a phone reloading the app, or a
        // trip to another admin page comes back instead of being lost.
        let kept: { at: number; working: Working } | null = null;
        try {
          const raw = localStorage.getItem(draftKey(formId));
          if (raw) {
            const parsed = JSON.parse(raw) as { at: number; working: Partial<Working> };
            // A draft kept before a setting existed lacks it; the saved value
            // fills the gap, so it isn't mistaken for an unsaved change.
            const merged = parsed?.working ? ({ ...fromDoc, ...parsed.working } as Working) : null;
            if (merged && JSON.stringify(merged) !== savedJson.current) {
              kept = { at: parsed.at, working: merged };
            } else {
              localStorage.removeItem(draftKey(formId));
            }
          }
          if (sessionStorage.getItem(copiedKey(formId))) {
            setIsCopy(true);
            sessionStorage.removeItem(copiedKey(formId));
          }
        } catch {}

        apply(kept ? kept.working : fromDoc);
        setRestoredAt(kept ? kept.at : null);
      } catch (err) {
        console.error("Failed to load form:", err);
        setNotFound(true);
      } finally {
        setLoading(false);
      }
    })();
  }, [user, formId, apply]);

  useEffect(() => {
    if (!unsaved) return;
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(draftKey(formId), JSON.stringify({ at: Date.now(), working }));
      } catch {}
    }, 500);
    return () => window.clearTimeout(timer);
  }, [working, unsaved, formId]);

  useEffect(() => {
    if (!unsaved) return;
    const confirmLeave = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", confirmLeave);
    return () => window.removeEventListener("beforeunload", confirmLeave);
  }, [unsaved]);

  /** Throws away the kept draft and goes back to the saved version. */
  const discardDraft = () => {
    try {
      localStorage.removeItem(draftKey(formId));
    } catch {}
    if (savedJson.current) apply(JSON.parse(savedJson.current) as Working);
    setRestoredAt(null);
  };

  const uploadLogo = async (blob: Blob) => {
    setUploadingLogo(true);
    try {
      // One name per form, so replacing a cover doesn't leave files behind.
      const ref = storageRef(storage, `formLogos/${formId}.jpg`);
      await uploadBytes(ref, blob, { contentType: "image/jpeg" });
      const url = await getDownloadURL(ref);
      setLogoUrl(url);
    } catch (err) {
      console.error("Failed to upload logo:", err);
    } finally {
      setUploadingLogo(false);
    }
  };

  const updateField = (id: string, patch: Partial<FormField>) => {
    setFields((prev) => prev.map((f) => (f.id === id ? { ...f, ...patch } : f)));
  };

  const setFieldType = (id: string, type: FieldType) => {
    setFields((prev) =>
      prev.map((f) => {
        if (f.id !== id) return f;
        return withType(f, type);
      })
    );
  };

  const addField = () => setFields((prev) => [...prev, emptyField()]);
  const removeField = (id: string) => setFields((prev) => prev.filter((f) => f.id !== id));
  const moveField = (index: number, dir: -1 | 1) => {
    setFields((prev) => {
      const next = [...prev];
      const target = index + dir;
      if (target < 0 || target >= next.length) return prev;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  // One set of helpers for options, grid rows and grid columns, since each is
  // an editable list of labels on the field.
  const addListItem = (fieldId: string, key: ListKey, prefix: string) => {
    setFields((prev) =>
      prev.map((f) =>
        f.id === fieldId
          ? ({ ...f, [key]: [...(f[key] ?? []), `${prefix} ${(f[key]?.length ?? 0) + 1}`] } as FormField)
          : f
      )
    );
  };
  const updateListItem = (fieldId: string, key: ListKey, index: number, value: string) => {
    setFields((prev) =>
      prev.map((f) =>
        f.id === fieldId
          ? ({ ...f, [key]: (f[key] ?? []).map((o, i) => (i === index ? value : o)) } as FormField)
          : f
      )
    );
  };
  const removeListItem = (fieldId: string, key: ListKey, index: number) => {
    setFields((prev) =>
      prev.map((f) =>
        f.id === fieldId
          ? ({ ...f, [key]: (f[key] ?? []).filter((_, i) => i !== index) } as FormField)
          : f
      )
    );
  };

  // Puts Name and Email questions at the top, so confirmations have an address.
  const addContactQuestions = () => {
    setFields((prev) => {
      const extra: FormField[] = [];
      if (!prev.some((f) => /name/i.test(f.label))) {
        extra.push({ ...emptyField("short_text"), label: "Your name", required: true });
      }
      extra.push({ ...emptyField("email"), label: "Email", required: true });
      return [...extra, ...prev];
    });
  };

  /**
   * Brings the linked Events-page entry in line with this form. Only what the
   * form owns is written; highlights, cancellation and a multi-day range set
   * on the Events page are left alone.
   */
  const syncEvent = async (eventId: string, w: Working) => {
    const ref = doc(db, "events", eventId);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      // Deleted on the Events page: forget the link rather than recreate it.
      await updateDoc(doc(db, "forms", formId), { eventId: deleteField() });
      setLinkedEventId("");
      return;
    }
    const ev = snap.data();
    const details = eventDetailsFrom(w, formId, sessionsOf(w));
    const update: Record<string, unknown> = { ...details };
    // An event can't be without a date or place, so a cleared one isn't copied.
    if (!details.date) delete update.date;
    if (!details.location) delete update.location;
    // A one-date form leaves a range set on the Events page alone, unless the
    // new date has moved past its end.
    if (!("endDate" in details) && details.date && ev.endDate && ev.endDate < details.date) update.endDate = "";
    if (logoUrl && logoUrl !== ev.image && (!ev.image || ev.image === savedLogo.current)) {
      update.image = logoUrl;
      update.imageAspect = 1;
    }
    await updateDoc(ref, update);
  };

  const save = async (): Promise<boolean> => {
    const cleanMapUrl = /^https:\/\/\S+$/i.test(mapUrl.trim()) ? mapUrl.trim() : "";
    // Sessions in date order, the earliest in the first row.
    const w = normalized(working);
    const sessions = sessionsOf(w);
    const isEvent = !!(w.eventDate.trim() || location.trim());
    setSaving(true);
    try {
      await updateDoc(doc(db, "forms", formId), {
        title: title.trim() || "Untitled form",
        description: description.trim(),
        fields: fields.map(sanitizeField),
        logoUrl,
        limitOneResponse,
        eventDate: w.eventDate.trim(),
        eventStart: w.eventStart.trim(),
        eventEnd: w.eventEnd.trim(),
        // Only an event on two or more dates keeps a sessions list.
        sessions: sessions.length > 1 ? sessions : deleteField(),
        // Only the chosen way of pricing several sessions is kept.
        bundlePrices: Object.keys(w.bundlePrices).length ? bundlesFrom(w.bundlePrices) : deleteField(),
        sessionDiscounts: w.sessionDiscounts.length ? discountsFrom(w.sessionDiscounts) : deleteField(),
        ticketTypes: w.ticketTypes.length ? ticketsFrom(w.ticketTypes) : deleteField(),
        // The regulars' discount was tried and dropped; clear any setting it left.
        noRegularsDiscount: deleteField(),
        location: location.trim(),
        locationNote: locationNote.trim(),
        hostName: hostName.trim(),
        ctaLabel: ctaLabel.trim(),
        // With ticket types, the dearest of them — so a form selling any paid
        // ticket is never treated as free, and people can't skip paying.
        price: w.ticketTypes.length
          ? Math.max(0, ...ticketsFrom(w.ticketTypes).map((t) => t.price))
          : Math.max(0, Math.round(Number(price) || 0)),
        mapUrl: cleanMapUrl,
        confirmationEmail: confirmationEmail ?? isEvent,
        emailSubject: emailSubject.trim(),
        emailMessage: emailMessage.trim(),
        updatedAt: serverTimestamp(),
      });
      if (linkedEventId) {
        try {
          await syncEvent(linkedEventId, w);
        } catch (err) {
          console.error("Failed to update the linked event:", err);
          setEventNotice("The form saved, but its event on the Events page didn't update. Save again to retry.");
        }
      }
      savedLogo.current = logoUrl;
      // Show what was saved: sessions sorted, empty rows gone.
      apply(w);
      savedJson.current = JSON.stringify(w);
      setRestoredAt(null);
      setIsCopy(false);
      try {
        localStorage.removeItem(draftKey(formId));
      } catch {}
      setSaved(true);
      setTimeout(() => setSaved(false), 1800);
      return true;
    } catch (err) {
      console.error("Failed to save form:", err);
      return false;
    } finally {
      setSaving(false);
    }
  };

  /** Puts this form on the Events page, built from the details above. */
  const addToEvents = async () => {
    const w = normalized(working);
    if (!w.eventDate.trim() || !location.trim()) {
      setEventNotice("Fill in the date and location above first — the Events page needs both.");
      return;
    }
    setEventBusy(true);
    setEventNotice("");
    try {
      if (unsaved && !(await save())) throw new Error("Form didn't save");
      const ref = await addDoc(collection(db, "events"), {
        endDate: "",
        ...eventDetailsFrom(w, formId, sessionsOf(w)),
        highlightsUrl: "",
        image: logoUrl || "",
        ...(logoUrl ? { imageAspect: 1 } : {}),
        createdAt: new Date().toISOString(),
      });
      await updateDoc(doc(db, "forms", formId), { eventId: ref.id });
      setLinkedEventId(ref.id);
      setEventNotice("Added to the Events page.");
    } catch (err) {
      console.error("Failed to add to the Events page:", err);
      setEventNotice("Couldn't add it to the Events page. Check the connection and try again.");
    } finally {
      setEventBusy(false);
    }
  };

  /** Links an event made earlier by hand, and brings it in line with this form. */
  const linkMatchingEvent = async () => {
    if (!matchingEvent) return;
    setEventBusy(true);
    setEventNotice("");
    try {
      if (unsaved && !(await save())) throw new Error("Form didn't save");
      await updateDoc(doc(db, "forms", formId), { eventId: matchingEvent.id });
      await syncEvent(matchingEvent.id, normalized(working));
      setLinkedEventId(matchingEvent.id);
      setMatchingEvent(null);
      setEventNotice("Linked. The event now matches this form.");
    } catch (err) {
      console.error("Failed to link the event:", err);
      setEventNotice("Couldn't link the event. Check the connection and try again.");
    } finally {
      setEventBusy(false);
    }
  };

  if (loading) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <Loader2 className="animate-spin text-[#7C3AED]" size={28} />
      </main>
    );
  }

  if (notFound) {
    return (
      <main className="min-h-screen flex flex-col items-center justify-center gap-3">
        <p className="text-gray-500 font-medium">This form doesn&apos;t exist.</p>
        <Link href="/admin/forms" className="text-sm font-bold text-[#7C3AED]">
          Back to Forms
        </Link>
      </main>
    );
  }

  const sessionCount = sessionsOf(working).length;
  const isSeriesNow = sessionCount > 1;
  const isEventNow = !!(eventDate.trim() || sessionCount > 0 || location.trim());
  const emailOn = confirmationEmail ?? isEventNow;
  const asksEmail = formAsksForEmail({ fields });
  const mapUrlInvalid = !!mapUrl.trim() && !/^https:\/\/\S+$/i.test(mapUrl.trim());

  return (
    <main className="min-h-screen py-8 md:py-10 px-4 md:px-10">
      <div className="max-w-3xl mx-auto">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
          <Link
            href="/admin/forms"
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-gray-500 hover:text-gray-800"
          >
            <ArrowLeft size={15} /> Forms
          </Link>
          <div className="flex items-center gap-3">
            {unsaved && !saving && (
              <span className="inline-flex items-center gap-1.5 text-xs font-bold text-amber-600">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                Unsaved changes
              </span>
            )}
            <button
              onClick={save}
              disabled={saving}
              className="inline-flex items-center gap-2 px-5 py-2.5 bg-[#7C3AED] text-white rounded-full text-sm font-bold hover:bg-[#6D28D9] transition-colors disabled:opacity-60 cursor-pointer"
            >
              {saving ? (
                <Loader2 size={16} className="animate-spin" />
              ) : saved ? (
                <Check size={16} />
              ) : null}
              {saved ? "Saved" : "Save"}
            </button>
          </div>
        </div>

        {restoredAt !== null && (
          <div className="mb-4 rounded-2xl bg-amber-50 border border-amber-200 px-5 py-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-amber-900">
              <span className="font-bold">Your unsaved changes are back.</span> Kept on this device
              at {atTime(restoredAt)}. Press Save to keep them for good.
            </p>
            <button
              onClick={discardDraft}
              className="text-xs font-bold text-amber-800 underline hover:no-underline cursor-pointer"
            >
              Discard them
            </button>
          </div>
        )}

        {isCopy && (
          <div className="mb-4 rounded-2xl bg-violet-50 border border-violet-200 px-5 py-4">
            <p className="text-sm text-violet-900">
              <span className="font-bold">This is a copy.</span> The questions, cover, venue, price
              and email were brought across — set the new date, save, then open it for responses on
              the Forms page.
            </p>
          </div>
        )}

        {/* Cover image. Always shown 1:1 — here and on the public page — so
            what you see in the preview is what people actually get. */}
        <div className="glass-card rounded-2xl p-4 mb-4">
          <div className="flex items-start gap-4">
            <div className="shrink-0">
              {logoUrl ? (
                <img
                  src={logoUrl}
                  alt="Cover"
                  className="w-28 h-28 aspect-square object-cover rounded-xl border border-gray-200"
                />
              ) : (
                <div className="w-28 h-28 aspect-square rounded-xl bg-gray-50 border border-dashed border-gray-200 flex items-center justify-center text-gray-300">
                  <ImageUp size={20} />
                </div>
              )}
            </div>

            <div className="flex-grow min-w-0">
              <p className="text-sm font-bold text-[#111827]">Cover image (optional)</p>
              <p className="text-xs text-slate-300 mt-0.5 leading-relaxed">
                Shown as a 1:1 square beside the title. Square images look best — others are
                cropped from the centre.
              </p>
              <div className="flex items-center gap-2 mt-3">
                <label className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white/60 border border-white/70 text-gray-600 rounded-full text-xs font-bold hover:bg-gray-100 transition-colors cursor-pointer">
                  {uploadingLogo ? <Loader2 size={13} className="animate-spin" /> : "Upload"}
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    disabled={uploadingLogo}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) {
                        setOriginalCover(file);
                        setCoverFile(file);
                      }
                      e.target.value = "";
                    }}
                  />
                </label>
                {originalCover && logoUrl && (
                  <button
                    onClick={() => setCoverFile(originalCover)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white/60 border border-white/70 text-gray-600 rounded-full text-xs font-bold hover:bg-gray-100 transition-colors cursor-pointer"
                  >
                    <Crop size={13} /> Adjust crop
                  </button>
                )}
                {logoUrl && (
                  <button
                    onClick={() => {
                      setOriginalCover(null);
                      setLogoUrl("");
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1.5 text-gray-400 hover:text-red-500 rounded-full text-xs font-bold cursor-pointer"
                  >
                    <X size={13} /> Remove
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Title + description */}
        <div className="glass-card rounded-2xl p-6 mb-4">
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Form title"
            className="w-full text-xl font-extrabold text-[#111827] placeholder:text-gray-300 focus:outline-none mb-3"
          />
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Description (optional)"
            rows={2}
            className="w-full text-sm text-gray-600 font-medium placeholder:text-gray-300 focus:outline-none resize-none"
          />
          <label className="flex items-center gap-2.5 mt-4 pt-4 border-t border-gray-100 text-sm font-semibold text-gray-600 cursor-pointer w-max">
            <input
              type="checkbox"
              checked={limitOneResponse}
              onChange={(e) => setLimitOneResponse(e.target.checked)}
              className="rounded accent-[#7C3AED]"
            />
            Limit to one response per person
          </label>
          {limitOneResponse && (
            <p className="text-xs text-slate-300 mt-1.5 ml-6">
              Remembered on their device after submitting — doesn&apos;t stop a different device or a cleared browser.
            </p>
          )}
        </div>

        {/* Event details — all optional; each row only appears publicly if filled */}
        <div className="glass-card rounded-2xl p-6 mb-4">
          <p className="text-sm font-bold text-[#111827] mb-1">Event details</p>
          <p className="text-xs text-slate-300 mb-5">
            Only for events. Adding a date or location turns this into an event page — cover
            image beside the title, and the questions behind a Register button. Leave both
            blank for a normal form (feedback, information, sign-ups) where the questions show
            straight away.
          </p>

          <div className="grid sm:grid-cols-3 gap-4 mb-4">
            <label className="block">
              <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
                {moreSessions.length > 0 ? "Session 1 — date" : "Date"}
              </span>
              <input
                type="date"
                value={eventDate}
                onChange={(e) => setEventDate(e.target.value)}
                className="glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700"
              />
            </label>
            <label className="block">
              <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
                Start time
              </span>
              <input
                type="time"
                value={eventStart}
                onChange={(e) => setEventStart(e.target.value)}
                className="glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700"
              />
            </label>
            <label className="block">
              <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
                End time
              </span>
              <input
                type="time"
                value={eventEnd}
                onChange={(e) => setEventEnd(e.target.value)}
                className="glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700"
              />
            </label>
          </div>

          {/* The same event on more dates. People choose which sessions they want. */}
          {moreSessions.map((s, i) => (
            <div key={s.id} className="grid grid-cols-[1fr_auto] sm:grid-cols-[1fr_1fr_1fr_auto] gap-x-4 gap-y-2 mb-4 items-end">
              <label className="block col-span-1">
                <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
                  Session {i + 2} — date
                </span>
                <input
                  type="date"
                  value={s.date}
                  onChange={(e) => updateSession(i, { date: e.target.value })}
                  className="glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700"
                />
              </label>
              <button
                type="button"
                onClick={() => removeSession(i)}
                aria-label={`Remove session ${i + 2}`}
                title="Remove this session"
                className="sm:order-last w-9 h-9 mb-0.5 rounded-full flex items-center justify-center text-gray-400 hover:text-red-500 hover:bg-red-50 transition-colors cursor-pointer"
              >
                <X size={16} />
              </button>
              <label className="block">
                <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
                  Start time
                </span>
                <input
                  type="time"
                  value={s.start ?? ""}
                  onChange={(e) => updateSession(i, { start: e.target.value })}
                  className="glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700"
                />
              </label>
              <label className="block">
                <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
                  End time
                </span>
                <input
                  type="time"
                  value={s.end ?? ""}
                  onChange={(e) => updateSession(i, { end: e.target.value })}
                  className="glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700"
                />
              </label>
            </div>
          ))}

          <div className="mb-5">
            {ticketTypes.length > 0 && !isSeriesNow ? (
              <p className="text-xs text-slate-400 leading-relaxed">
                This event has ticket types, so it runs on one date. To run it as several sessions,
                remove the ticket types under the price first.
              </p>
            ) : (
              <button
                type="button"
                onClick={addSession}
                className="inline-flex items-center gap-1.5 text-xs font-bold text-[#7C3AED] hover:underline cursor-pointer"
              >
                <Plus size={14} />
                {moreSessions.length > 0 ? "Add another session" : "Runs more than once? Add another session"}
              </button>
            )}
            {isSeriesNow && (
              <p className="text-xs text-slate-400 mt-1.5 leading-relaxed">
                {sessionCount} sessions. People pick the sessions they want
                {Number(price) > 0
                  ? ` and pay ₹${Number(price).toLocaleString("en-IN")} for each.`
                  : " — it's free."}{" "}
                Sessions are put in date order when you save.
              </p>
            )}
          </div>

          <div className="grid sm:grid-cols-2 gap-4 mb-4">
            <label className="block">
              <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
                Location
              </span>
              <input
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder="The Nest"
                className="glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700 placeholder:text-gray-300"
              />
            </label>
            <label className="block">
              <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
                Address line
              </span>
              <input
                value={locationNote}
                onChange={(e) => setLocationNote(e.target.value)}
                placeholder="J. P. Nagar, Bengaluru"
                className="glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700 placeholder:text-gray-300"
              />
            </label>
          </div>

          <label className="block mb-4">
            <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
              Google Maps link
            </span>
            <input
              type="url"
              inputMode="url"
              value={mapUrl}
              onChange={(e) => setMapUrl(e.target.value)}
              placeholder="https://maps.app.goo.gl/…"
              className={`glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700 placeholder:text-gray-300 ${
                mapUrlInvalid ? "ring-1 ring-red-300" : ""
              }`}
            />
            <span className={`block text-xs mt-1.5 ${mapUrlInvalid ? "text-red-500 font-semibold" : "text-slate-300"}`}>
              {mapUrlInvalid
                ? "Paste the full link, starting with https:// — it won't be saved otherwise."
                : "In Google Maps: Share → Copy link. The location name links here on the event page, ticket and email."}
            </span>
          </label>

          <div className="grid sm:grid-cols-2 gap-4">
            <label className="block">
              <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
                Presented by
              </span>
              <input
                value={hostName}
                onChange={(e) => setHostName(e.target.value)}
                placeholder="Vetaas Education Foundation"
                className="glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700 placeholder:text-gray-300"
              />
            </label>
            <label className="block">
              <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
                Button label
              </span>
              <input
                value={ctaLabel}
                onChange={(e) => setCtaLabel(e.target.value)}
                placeholder="Register"
                className="glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700 placeholder:text-gray-300"
              />
            </label>
          </div>

          <div className="mt-4 pt-4 border-t border-gray-100">
            {ticketTypes.length === 0 && (
            <>
            <label className="block max-w-xs">
              <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
                {isSeriesNow ? "Price per session (₹)" : "Ticket price (₹)"}
              </span>
              <input
                type="number"
                min={0}
                step={1}
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                placeholder="0"
                className="glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700 placeholder:text-gray-300"
              />
            </label>
            <p className="text-xs text-slate-300 mt-2 leading-relaxed">
              {Number(price) > 0
                ? isSeriesNow
                  ? `The price for one session. People pay through Razorpay before their place is confirmed — set a price for booking more sessions below, or leave it at ₹${Number(price).toLocaleString("en-IN")} each.`
                  : `People pay ₹${Number(price).toLocaleString("en-IN")} through Razorpay before their place is confirmed. Money settles to the Vetaas account.`
                : "Leave at 0 for a free event — people just fill the form."}
            </p>
            </>
            )}

            {/* Ticket types — one-date events: Solo ₹599, Bring a friend ₹499 (min 2)… */}
            {!isSeriesNow && (
              <div className={ticketTypes.length ? "" : "mt-4"}>
                {ticketTypes.length > 0 && (
                  <>
                    <p className="text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1">
                      Ticket types
                    </p>
                    <p className="text-xs text-slate-400 mb-3 leading-relaxed">
                      People choose how many of each. Prices are per person; set a minimum for
                      tickets like &quot;Bring a friend&quot; that need 2 or more.
                    </p>
                  </>
                )}
                <div className="space-y-3">
                  {ticketTypes.map((t, i) => {
                    const bad =
                      !t.name.trim() || t.price.trim() === "" || cleanTicketTypes(ticketsFrom([t])).length === 0;
                    return (
                      <div key={t.id} className="rounded-xl border border-gray-200 bg-white/60 p-3">
                        <div className="grid grid-cols-[1fr_auto] sm:grid-cols-[1fr_7rem_5rem_auto] gap-2 items-end">
                          <label className="block col-span-1">
                            <span className="block text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Name</span>
                            <input
                              value={t.name}
                              onChange={(e) => updateTicketType(i, { name: e.target.value })}
                              placeholder="Solo"
                              maxLength={60}
                              className="glass-input w-full rounded-lg px-3 py-1.5 text-sm text-gray-700 placeholder:text-gray-300"
                            />
                          </label>
                          <button
                            type="button"
                            onClick={() => removeTicketType(i)}
                            aria-label={`Remove ${t.name || "this ticket type"}`}
                            className="sm:order-last w-8 h-8 mb-0.5 rounded-full flex items-center justify-center text-gray-400 hover:text-red-500 hover:bg-red-50 transition-colors cursor-pointer"
                          >
                            <X size={15} />
                          </button>
                          <label className="block">
                            <span className="block text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Price ₹</span>
                            <input
                              type="number"
                              min={0}
                              step={1}
                              value={t.price}
                              onChange={(e) => updateTicketType(i, { price: e.target.value })}
                              placeholder="e.g. 599"
                              className="glass-input w-full rounded-lg px-3 py-1.5 text-sm text-gray-700 placeholder:text-gray-300"
                            />
                          </label>
                          <label className="block">
                            <span className="block text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Min</span>
                            <input
                              type="number"
                              min={1}
                              max={20}
                              step={1}
                              value={t.min}
                              onChange={(e) => updateTicketType(i, { min: e.target.value })}
                              className="glass-input w-full rounded-lg px-3 py-1.5 text-sm text-gray-700"
                            />
                          </label>
                        </div>
                        <input
                          value={t.description}
                          onChange={(e) => updateTicketType(i, { description: e.target.value })}
                          placeholder="What's included (optional) — e.g. refreshments, art supplies"
                          maxLength={200}
                          className="glass-input w-full rounded-lg px-3 py-1.5 mt-2 text-sm text-gray-700 placeholder:text-gray-300"
                        />
                        {bad && (
                          <p className="text-xs text-amber-600 mt-1.5">
                            {!t.name.trim()
                              ? "Give this ticket a name — otherwise it's left out."
                              : t.price.trim() === ""
                                ? "Type a price for this ticket (0 if it's free) — otherwise it's left out."
                                : "Use a whole amount in rupees — otherwise this ticket is left out."}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
                {ticketTypes.length < 10 && (
                  <button
                    type="button"
                    onClick={addTicketType}
                    className="inline-flex items-center gap-1.5 mt-3 text-xs font-bold text-[#7C3AED] hover:underline cursor-pointer"
                  >
                    <Plus size={14} />
                    {ticketTypes.length ? "Add another ticket type" : "Different ticket types? e.g. Solo, Bring a friend"}
                  </button>
                )}
              </div>
            )}

            {/* A set price for booking 2, 3… sessions of a paid series */}
            {isSeriesNow && Number(price) > 0 && (
              <div className="mt-5">
                <p className="text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-2">
                  Price for more sessions
                </p>
                {/* One way or the other — only the chosen one is saved. */}
                <div className="inline-flex bg-slate-100 rounded-lg p-0.5 mb-3">
                  {(
                    [
                      { key: "set", label: "Set prices" },
                      { key: "percent", label: "% off" },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.key}
                      type="button"
                      onClick={() => setPriceMode(m.key)}
                      aria-pressed={priceMode === m.key}
                      className={`px-3 py-1.5 rounded-md text-[13px] font-medium transition-colors cursor-pointer ${
                        priceMode === m.key ? "bg-white text-slate-900 shadow-sm" : "text-slate-500 hover:text-slate-700"
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>

                {priceMode === "percent" ? (
                  <>
                    <p className="text-xs text-slate-400 mb-3 leading-relaxed">
                      Optional. A percentage off the whole booking for choosing several sessions.
                    </p>
                    {sessionDiscounts.map((d, i) => {
                      const min = Number(d.minSessions);
                      const ok = cleanDiscounts([{ minSessions: min, percent: Number(d.percent) }]).length > 0;
                      const example = ok
                        ? sessionPrice(Number(price), min, null, discountsFrom(sessionDiscounts))
                        : null;
                      return (
                        <div key={i} className="mb-2.5">
                          <div className="flex flex-wrap items-center gap-2 text-sm text-gray-600">
                            <span>Book</span>
                            <input
                              type="number"
                              min={2}
                              step={1}
                              value={d.minSessions}
                              onChange={(e) => updateDiscount(i, { minSessions: e.target.value })}
                              aria-label="Number of sessions"
                              className="glass-input w-16 rounded-lg px-2 py-1.5 text-sm text-gray-700 text-center"
                            />
                            <span>or more sessions:</span>
                            <input
                              type="number"
                              min={1}
                              max={90}
                              step={1}
                              value={d.percent}
                              onChange={(e) => updateDiscount(i, { percent: e.target.value })}
                              aria-label="Percent off"
                              className="glass-input w-16 rounded-lg px-2 py-1.5 text-sm text-gray-700 text-center"
                            />
                            <span>% off</span>
                            <button
                              type="button"
                              onClick={() => removeDiscount(i)}
                              aria-label="Remove this discount"
                              className="w-8 h-8 rounded-full flex items-center justify-center text-gray-400 hover:text-red-500 hover:bg-red-50 transition-colors cursor-pointer"
                            >
                              <X size={15} />
                            </button>
                          </div>
                          <p className={`text-xs mt-1 ${ok ? "text-slate-400" : "text-amber-600"}`}>
                            {ok && example
                              ? `${min} sessions: ₹${example.regular.toLocaleString("en-IN")} → ₹${example.total.toLocaleString("en-IN")}` +
                                (min > sessionCount ? ` — this event only has ${sessionCount}, so no one can reach it yet.` : "")
                              : "Use 2 or more sessions and 1–90% off — otherwise this rule is ignored."}
                          </p>
                        </div>
                      );
                    })}
                    {sessionDiscounts.length < 3 && (
                      <button
                        type="button"
                        onClick={addDiscount}
                        className="inline-flex items-center gap-1.5 text-xs font-bold text-[#7C3AED] hover:underline cursor-pointer"
                      >
                        <Plus size={14} />
                        {sessionDiscounts.length ? "Add another discount" : "Add a discount for booking more sessions"}
                      </button>
                    )}
                    {sessionDiscounts.length > 0 && (
                      <p className="text-xs text-slate-400 mt-2 leading-relaxed">
                        The biggest discount a booking qualifies for comes off the whole booking.
                      </p>
                    )}
                  </>
                ) : (
                <>
                <p className="text-xs text-slate-400 mb-3 leading-relaxed">
                  Optional. Leave a row blank to charge ₹{Number(price).toLocaleString("en-IN")} for
                  each session.
                </p>
                <div className="space-y-2">
                  <div className="flex items-center gap-3 text-sm text-gray-600">
                    <span className="w-24 shrink-0">1 session</span>
                    <span className="font-semibold text-gray-700">₹{Number(price).toLocaleString("en-IN")}</span>
                  </div>
                  {Array.from({ length: sessionCount - 1 }, (_, i) => i + 2).map((count) => {
                    const typed = bundlePrices[String(count)] ?? "";
                    const regular = Number(price) * count;
                    const invalid =
                      typed.trim() !== "" &&
                      cleanBundles([{ sessions: count, price: Number(typed) }]).length === 0;
                    return (
                      <div key={count}>
                        <div className="flex items-center gap-3 text-sm text-gray-600">
                          <span className="w-24 shrink-0">{count} sessions</span>
                          <span className="text-gray-400">₹</span>
                          <input
                            type="number"
                            min={1}
                            step={1}
                            value={typed}
                            onChange={(e) => setBundlePrice(count, e.target.value)}
                            placeholder={String(regular)}
                            aria-label={`Price for ${count} sessions`}
                            className="glass-input w-28 rounded-lg px-3 py-1.5 text-sm text-gray-700 placeholder:text-gray-300"
                          />
                          {typed.trim() === "" && (
                            <span className="text-xs text-slate-300">{count} × ₹{Number(price).toLocaleString("en-IN")}</span>
                          )}
                        </div>
                        {invalid && (
                          <p className="text-xs text-amber-600 mt-1 ml-[6.75rem]">
                            Enter a whole amount in rupees — otherwise {count} sessions cost ₹
                            {regular.toLocaleString("en-IN")}.
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
                </>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Events page — the details above are typed once and the event copies them */}
        {isEventNow && (
          <div className="glass-card rounded-2xl p-6 mb-4">
            {linkedEventId ? (
              <div className="flex items-start gap-3">
                <CalendarCheck size={18} className="text-green-600 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <p className="text-sm font-bold text-[#111827] mb-1">On the Events page</p>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    Saving this form updates the event&apos;s title, date, time, location and map
                    link there too, and its Register button opens this form. Add a highlights reel
                    or a different poster on the{" "}
                    <Link href="/admin/events" className="font-semibold text-[#7C3AED] hover:underline">
                      Events page
                    </Link>
                    .
                  </p>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-[#111827] mb-1">Show on the Events page</p>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    {matchingEvent
                      ? `“${matchingEvent.title || "An event"}” on the Events page already links to this form. Link the two and that event will match this form from now on — its title, date, time and place update when you save here.`
                      : "Creates the event from the details above — no need to type them again — with Register opening this form. After that, saving here keeps the event up to date."}
                  </p>
                </div>
                <button
                  onClick={matchingEvent ? linkMatchingEvent : addToEvents}
                  disabled={eventBusy || saving}
                  className="shrink-0 inline-flex items-center gap-2 px-4 py-2 rounded-full bg-[#7C3AED] text-white text-xs font-bold hover:bg-[#6D28D9] transition-colors disabled:opacity-60 cursor-pointer"
                >
                  {eventBusy ? <Loader2 size={14} className="animate-spin" /> : <CalendarPlus size={14} />}
                  {matchingEvent ? "Link to that event" : "Add to Events page"}
                </button>
              </div>
            )}
            {eventNotice && (
              <p className="text-xs font-semibold text-[#7C3AED] mt-3">{eventNotice}</p>
            )}
          </div>
        )}

        {/* Confirmation email */}
        <div className="glass-card rounded-2xl p-6 mb-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="inline-flex items-center gap-2 text-sm font-bold text-[#111827] mb-1">
                <Mail size={15} className="text-[#7C3AED]" /> Confirmation email
              </p>
              <p className="text-xs text-slate-400 leading-relaxed">
                {isEventNow
                  ? "Sent when someone registers (for paid events, once payment clears) with the date, time, location and map link, their QR ticket, and an Add to calendar invite."
                  : "Sent when someone submits this form, with your message below."}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={emailOn}
              aria-label="Send confirmation email"
              onClick={() => setConfirmationEmail(!emailOn)}
              className={`relative shrink-0 w-11 h-6 rounded-full transition-colors cursor-pointer ${
                emailOn ? "bg-[#7C3AED]" : "bg-gray-200"
              }`}
            >
              <span
                className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                  emailOn ? "translate-x-5" : ""
                }`}
              />
            </button>
          </div>

          {emailOn && (
            <div className="mt-5 space-y-4">
              {!asksEmail && (
                <div className="rounded-xl bg-amber-50 border border-amber-200 px-4 py-3">
                  <p className="text-sm font-semibold text-amber-800">No question asks for an email address.</p>
                  <p className="text-xs text-amber-700 mt-0.5 leading-relaxed">
                    {Number(price) > 0
                      ? "Paid registrations fall back to the email entered at payment, but asking makes sure everyone gets their ticket."
                      : "Without one there's nowhere to send the confirmation."}
                  </p>
                  <button
                    type="button"
                    onClick={addContactQuestions}
                    className="mt-2 text-xs font-bold text-[#7C3AED] hover:text-[#6D28D9] cursor-pointer"
                  >
                    + Add Name and Email questions
                  </button>
                </div>
              )}

              <label className="block">
                <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
                  Subject
                </span>
                <input
                  value={emailSubject}
                  onChange={(e) => setEmailSubject(e.target.value)}
                  placeholder={
                    isEventNow
                      ? `You're registered for ${title.trim() || "this event"}`
                      : `Thanks for your response to ${title.trim() || "this form"}`
                  }
                  className="glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700 placeholder:text-gray-300"
                />
              </label>

              <label className="block">
                <span className="block text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-1.5">
                  Message
                </span>
                <textarea
                  value={emailMessage}
                  onChange={(e) => setEmailMessage(e.target.value)}
                  rows={4}
                  placeholder="Anything they should know: what to bring, parking, who to call on the day."
                  className="glass-input w-full rounded-lg px-3 py-2 text-sm text-gray-700 placeholder:text-gray-300 resize-y"
                />
                {/* The form document is public — the registration page reads it —
                    so this note can be read without registering. */}
                <span className="block text-[11px] text-amber-600 mt-1.5">
                  Anyone can read this message, even without registering. Don&apos;t put private
                  links here, like a Zoom or WhatsApp group link for paid guests only.
                </span>
              </label>
            </div>
          )}
        </div>

        {/* Fields */}
        <div className="space-y-4">
          {fields.map((field, i) => (
            <div key={field.id} className="glass-card rounded-2xl p-5">
              <div className="flex flex-col sm:flex-row sm:items-start gap-3 mb-4">
                <input
                  value={field.label}
                  onChange={(e) => updateField(field.id, { label: e.target.value })}
                  placeholder="Question"
                  className="w-full min-w-0 sm:flex-grow font-semibold text-[#111827] placeholder:text-gray-300 border-b border-gray-200 pb-2 focus:outline-none focus:border-[#7C3AED]"
                />
                <select
                  value={field.type}
                  onChange={(e) => setFieldType(field.id, e.target.value as FieldType)}
                  className="w-full sm:w-auto min-w-0 max-w-full shrink-0 bg-white text-sm font-semibold text-gray-600 border border-gray-200 rounded-lg px-3 py-2 focus:outline-none cursor-pointer"
                >
                  {FIELD_TYPE_GROUPS.map((group) => (
                    <optgroup key={group.label} label={group.label}>
                      {group.types.map((t) => (
                        <option key={t} value={t}>
                          {FIELD_TYPE_LABELS[t]}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>

              {OPTION_FIELD_TYPES.includes(field.type) && (
                <div className="space-y-2 mb-4 pl-1">
                  {(field.options ?? []).map((opt, oi) => (
                    <div key={oi} className="flex items-center gap-2">
                      <span className="text-gray-300 text-sm">
                        {field.type === "checkboxes" ? "☐" : "○"}
                      </span>
                      <input
                        value={opt}
                        onChange={(e) => updateListItem(field.id, "options", oi, e.target.value)}
                        className="flex-grow text-sm text-gray-700 font-medium border-b border-transparent hover:border-gray-200 focus:border-[#7C3AED] focus:outline-none py-1"
                      />
                      <button
                        onClick={() => removeListItem(field.id, "options", oi)}
                        className="text-gray-300 hover:text-red-500 cursor-pointer"
                        aria-label="Remove option"
                      >
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                  <button
                    onClick={() => addListItem(field.id, "options", "Option")}
                    className="text-xs font-bold text-[#7C3AED] hover:text-[#6D28D9] cursor-pointer"
                  >
                    + Add option
                  </button>
                </div>
              )}

              {field.type === "linear_scale" && (
                <div className="mb-4 pl-1 space-y-3">
                  <div className="flex flex-wrap items-center gap-2 text-sm text-gray-600">
                    <select
                      value={field.scaleMin === 0 ? 0 : 1}
                      onChange={(e) => updateField(field.id, { scaleMin: Number(e.target.value) })}
                      aria-label="Scale starts at"
                      className="border border-gray-200 rounded-lg px-2.5 py-1.5 cursor-pointer focus:outline-none"
                    >
                      {[0, 1].map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                    <span>to</span>
                    <select
                      value={field.scaleMax ?? 5}
                      onChange={(e) => updateField(field.id, { scaleMax: Number(e.target.value) })}
                      aria-label="Scale ends at"
                      className="border border-gray-200 rounded-lg px-2.5 py-1.5 cursor-pointer focus:outline-none"
                    >
                      {[2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="grid sm:grid-cols-2 gap-3">
                    <input
                      value={field.minLabel ?? ""}
                      onChange={(e) => updateField(field.id, { minLabel: e.target.value })}
                      placeholder={`Label for ${field.scaleMin === 0 ? 0 : 1} (optional)`}
                      className="text-sm text-gray-700 border-b border-gray-200 py-1.5 focus:outline-none focus:border-[#7C3AED] placeholder:text-gray-300"
                    />
                    <input
                      value={field.maxLabel ?? ""}
                      onChange={(e) => updateField(field.id, { maxLabel: e.target.value })}
                      placeholder={`Label for ${field.scaleMax ?? 5} (optional)`}
                      className="text-sm text-gray-700 border-b border-gray-200 py-1.5 focus:outline-none focus:border-[#7C3AED] placeholder:text-gray-300"
                    />
                  </div>
                </div>
              )}

              {field.type === "rating" && (
                <div className="mb-4 pl-1 flex flex-wrap items-center gap-2 text-sm text-gray-600">
                  <span>Stars</span>
                  <select
                    value={field.ratingMax ?? 5}
                    onChange={(e) => updateField(field.id, { ratingMax: Number(e.target.value) })}
                    aria-label="Number of stars"
                    className="border border-gray-200 rounded-lg px-2.5 py-1.5 cursor-pointer focus:outline-none"
                  >
                    {[3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                  <span className="text-amber-400 tracking-wider" aria-hidden>
                    {"★".repeat(field.ratingMax ?? 5)}
                  </span>
                </div>
              )}

              {GRID_FIELD_TYPES.includes(field.type) && (
                <div className="mb-4 pl-1 grid sm:grid-cols-2 gap-6">
                  {(["rows", "columns"] as const).map((key) => (
                    <div key={key}>
                      <p className="text-[11px] font-bold uppercase tracking-wider text-gray-400 mb-2">
                        {key === "rows" ? "Rows" : "Columns"}
                      </p>
                      <div className="space-y-2">
                        {(field[key] ?? []).map((item, idx) => (
                          <div key={idx} className="flex items-center gap-2">
                            <span className="w-4 text-right text-xs text-gray-300">{idx + 1}.</span>
                            <input
                              value={item}
                              onChange={(e) => updateListItem(field.id, key, idx, e.target.value)}
                              className="flex-grow text-sm text-gray-700 font-medium border-b border-transparent hover:border-gray-200 focus:border-[#7C3AED] focus:outline-none py-1"
                            />
                            <button
                              onClick={() => removeListItem(field.id, key, idx)}
                              className="text-gray-300 hover:text-red-500 cursor-pointer"
                              aria-label={key === "rows" ? "Remove row" : "Remove column"}
                            >
                              <X size={14} />
                            </button>
                          </div>
                        ))}
                        <button
                          onClick={() => addListItem(field.id, key, key === "rows" ? "Row" : "Column")}
                          className="text-xs font-bold text-[#7C3AED] hover:text-[#6D28D9] cursor-pointer"
                        >
                          + Add {key === "rows" ? "row" : "column"}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {field.type === "file_upload" && (
                <p className="mb-4 pl-1 text-xs text-slate-400">
                  Respondents upload one PDF, Word, Excel, PowerPoint, text or image file, up to 10 MB.
                </p>
              )}

              {(field.type === "date" || field.type === "time") && (
                <p className="mb-4 pl-1 text-xs text-slate-400">
                  Respondents pick a {field.type} using the{" "}
                  {field.type === "date" ? "calendar" : "clock"} on their device.
                </p>
              )}

              <div className="flex items-center justify-between pt-3 border-t border-gray-100">
                <label className="inline-flex items-center gap-2 text-xs font-semibold text-gray-500 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={field.required}
                    onChange={(e) => updateField(field.id, { required: e.target.checked })}
                    className="rounded accent-[#7C3AED]"
                  />
                  Required
                </label>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => moveField(i, -1)}
                    disabled={i === 0}
                    className="inline-flex items-center justify-center w-7 h-7 text-gray-400 hover:text-gray-700 disabled:opacity-30 cursor-pointer"
                    aria-label="Move up"
                  >
                    <ChevronUp size={15} />
                  </button>
                  <button
                    onClick={() => moveField(i, 1)}
                    disabled={i === fields.length - 1}
                    className="inline-flex items-center justify-center w-7 h-7 text-gray-400 hover:text-gray-700 disabled:opacity-30 cursor-pointer"
                    aria-label="Move down"
                  >
                    <ChevronDown size={15} />
                  </button>
                  <button
                    onClick={() => removeField(field.id)}
                    className="inline-flex items-center justify-center w-7 h-7 text-gray-400 hover:text-red-500 cursor-pointer"
                    aria-label="Delete question"
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>

        <button
          onClick={addField}
          className="mt-4 w-full inline-flex items-center justify-center gap-2 px-5 py-3 bg-white border border-dashed border-gray-300 text-gray-500 rounded-2xl text-sm font-bold hover:border-[#7C3AED] hover:text-[#7C3AED] transition-colors cursor-pointer"
        >
          <Plus size={16} /> Add question
        </button>
      </div>
      {coverFile && (
        <ImageCropper
          file={coverFile}
          title="Crop cover image"
          defaultAspect={1}
          aspects={[1]}
          onCancel={() => setCoverFile(null)}
          onDone={(blob) => {
            setCoverFile(null);
            uploadLogo(blob);
          }}
        />
      )}
    </main>
  );
}
