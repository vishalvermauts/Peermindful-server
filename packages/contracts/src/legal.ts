/*
 * The one source for the Privacy policy, Terms of use, "Your data and permissions" and "How PeerMindful uses AI" (A66).
 * The Android screens and the API's public pages render these objects, and docs/legal/*.md is generated from them
 * (`node packages/contracts/scripts/legal-docs.mjs`; a test fails when they differ). Edit here, then regenerate.
 *
 * Every statement must match the code. When behaviour changes, change the text, the version and the date together.
 * DRAFT: none of this has been reviewed by a lawyer.
 */

/** Facts only the founder can supply. While null, the text points to the Contact us form. Never guess a value. */
export const LEGAL_OPERATOR: { companyName: string | null; address: string | null; supportEmail: string | null } = {
  companyName: "WebGloreMedia",
  address: null,
  supportEmail: "contact@peermindful.com",
};

/** How long deleted data may stay in backups (DEC-076). The deletion screen, the public page and these documents all say it. */
export const BACKUP_PURGE_DAYS = 30;
export const BACKUP_PURGE_STATEMENT = `Copies in backups are removed within ${BACKUP_PURGE_DAYS} days.`;

export const LEGAL_VERSION = "0.6 (draft)";
export const LEGAL_LAST_UPDATED = "26 December 2026";
export const LEGAL_DRAFT_NOTICE = "Draft awaiting legal review. It describes how PeerMindful works today and may change before launch.";
/** How long a person has to act on a deletion request made on the web page. A founder commitment to confirm (KNOWN_ISSUES). */
export const DELETION_REQUEST_DAYS = 30;

export type LegalDocId = "privacy" | "terms" | "data" | "ai";
export interface LegalSection {
  id: string;
  heading: string;
  paragraphs?: string[];
  bullets?: string[];
}
export interface LegalDoc {
  id: LegalDocId;
  title: string;
  summary: string;
  sections: LegalSection[];
}

const CONTACT = LEGAL_OPERATOR.supportEmail === null ? "through the Contact us form in the app" : `through the Contact us form in the app or at ${LEGAL_OPERATOR.supportEmail}`;
const OPERATOR = LEGAL_OPERATOR.companyName === null
  ? "the operator of PeerMindful. The legal name and address of the operator have not been published yet"
  : `${LEGAL_OPERATOR.companyName}${LEGAL_OPERATOR.address === null ? "" : `, ${LEGAL_OPERATOR.address}`}`;
/** The founder-approved disclosure sentence (rule 16 item 3, DEC-042). A test keeps it equal to the onboarding copy. */
export const LEGAL_TIMING_STATEMENT =
  "PeerMindful uses an astrology-inspired framework to personalise the timing of suggestions from your birth details. It is a prompt for reflection, not a scientific prediction, and it is never shown to you as a chart.";

/** Shown where it matters in the app (setup, How readings are made, Support, About, Companion) and in the Terms. */
export const MEDICAL_NOTICE =
  "PeerMindful is for self-reflection. It is not a medical device and does not give medical, psychological or crisis advice. If you are struggling, please see a health professional or open Support and safety.";

/** Shown once before the first use of Companion, and again on request. It must match "How PeerMindful uses AI". */
export const COMPANION_AI_NOTICE: readonly string[] = [
  "Companion replies are written by AI.",
  "What you write is sent to the AI provider so that a reply can be written, with some of your recent messages in that conversation and your goals and priorities. Kept memories and recent check-ins are included only while memory use is on.",
  "Replies can be wrong, so check anything important yourself.",
  "Companion is not therapy and not a crisis service. Support and safety lists crisis lines.",
];

const privacy: LegalDoc = {
  id: "privacy",
  title: "Privacy policy",
  summary: "What PeerMindful collects, why, where it goes, how long it is kept and the choices you have.",
  sections: [
    {
      id: "who",
      heading: "Who is responsible",
      paragraphs: [`PeerMindful is a self-reflection app for adults, published on Google Play by ${OPERATOR}. The party responsible for your information is ${OPERATOR}. You can reach us ${CONTACT}.`],
    },
    {
      id: "collect",
      heading: "What we collect",
      paragraphs: ["We collect what you give us, what is needed to sign you in and what the app works out to show you."],
      bullets: [
        "Sign-in identity. You can sign in with Google, an emailed link or, for accounts we set up, a password. Google Firebase Authentication holds your email address and, with Google sign-in, the name and picture on your Google account. Our own database stores a sign-in reference and the date your email was verified, not your email address.",
        "Profile. The name you choose, your country, language setting, time zone, preferred tone and the areas of life that matter to you.",
        "Birth details. Your birth date, and your birth time and place if you add them. They are encrypted.",
        "People you add. A name or label, how you know them and their birth details. The birth details are encrypted. The name and relationship are stored separately from your main records, without field encryption.",
        "Check-ins. Mood, energy and any note you write.",
        "Companion conversations. Your messages and the replies. Message text is encrypted.",
        "Memories, echoes and goals. Things you keep or confirm, echoes (themes that keep coming up in your notes) suggested to you, and goals and steps you add.",
        "Your answers. Whether a reading fitted, feedback on readings, echoes and descriptions of you, and any note you add.",
        "Messages to us. What you send through Contact us, with the reply address if you give one. They are encrypted.",
        "Reports. When you use Report this on AI-written text: which page or reply it was, the reason you chose and your note. The note is encrypted. A reported reply may be read by us to look into it.",
        "Time travel. Readings written for past or future dates you choose, and your answers and notes about past dates.",
        "What is written for you. Daily readings, descriptions and chapters about your nature, kept so that they read the same when you return.",
        "Consent records. What you agreed to, which wording and when.",
        "Notifications. If you switch on push notifications, a device token so that a notification can reach your phone, the kind of phone, the app version, your time zone and the times you chose. A reminder set only on your phone needs no token.",
        "Crash reports. If the app fails, Google Firebase Crashlytics receives where in the code it happened, the kind of error, the phone model, Android version, app version, the time and a random install number. It does not receive your name, email, account or anything you wrote. You can switch this off in Settings.",
        "Technical records. Which service was requested, when, whether it worked, a scrambled account code, and how much AI processing was used. We keep a record that a safety response was shown when a message suggested you may be at risk. Your internet address is used briefly to limit abuse.",
        "Activity record. When you first and last used PeerMindful, on which kind of app (Android or web) and which app version, updated at most once a minute. It is linked to your account and lets us count active members and see which app versions are in use. It is shown to us only with a scrambled account code, never with your name or email address, and it is deleted with your account.",
      ],
    },
    {
      id: "not-collected",
      heading: "What we do not collect",
      paragraphs: ["The app does not ask for your precise location, contacts, camera, microphone, photos or files, and never reads your location in the background. It asks for your approximate location only if you tap Use my current location in Settings. The position is used on your phone to find the nearest town in the app's own list and is then discarded: it is not sent to us or stored. If you confirm the town, its country and your time zone are saved to your account. It contains no advertising and no analytics. We do not sell your information and we do not share it for advertising."],
    },
    {
      id: "birth",
      heading: "Birth details and personal timing",
      paragraphs: [
        LEGAL_TIMING_STATEMENT,
        "Your birth details are never used for advertising, pricing, eligibility or profiling for another purpose, and they are never written to our logs. You can delete them in Settings, then Personal timing. This turns personal timing off and everything else keeps working.",
      ],
    },
    {
      id: "why",
      heading: "Why we use it and our legal bases",
      paragraphs: ["These legal bases are proposed and are still to be confirmed by a lawyer."],
      bullets: [
        "To provide the service you asked for (contract): your account, readings, conversations, goals and history.",
        "With your consent: birth details and personal timing, finding echoes (themes that repeat) across your notes, using your notes and messages in readings, and notifications. You can withdraw consent at any time.",
        "For our legitimate interests: keeping the service secure, preventing abuse, limiting cost and answering your messages.",
        "To meet legal duties, such as answering a lawful request.",
        "Some of what you write may be sensitive, for example about health or relationships. We use it only to give you the feature you chose.",
      ],
    },
    {
      id: "ai",
      heading: "AI processing and where your information goes",
      paragraphs: [
        "PeerMindful writes some of its text with AI models. Companion messages and personal text are processed by our AI model router, router.helixengine.app, which follows the OpenAI interface. We have not yet confirmed where it processes data or its terms on retention and training.",
        "Spoken readings are created by Amazon Polly, an Amazon Web Services service in Sydney, Australia, from the text of the page.",
        "Only what is needed for the page or reply being written is sent. Your birth date, time and place are not sent. Your account details, email address and profile name are not sent. Names of other people are not sent unless you wrote them yourself. See How PeerMindful uses AI for the detail.",
        "Other processors are Google (Firebase Authentication and Google sign-in) and Amazon Web Services, which hosts the app service in Sydney, Australia. Our website, peermindful.com, is hosted by Vercel, which keeps short technical logs of visits, such as the internet address and the page requested. The website uses no cookies and no analytics. If you sign in on the website, your sign-in session and a few settings are kept in your browser. If push notifications are switched on, the message is delivered through the Expo push service and Google Firebase Cloud Messaging. The morning message says only that your page is ready. It carries that day's headline, which is written from your information and may show on your lock screen, only if you switch that on. These services may process information outside your country.",
        "We may also disclose information where the law requires it.",
      ],
    },
    {
      id: "retention",
      heading: "How long we keep it",
      bullets: [
        "Most information is kept until you delete it or delete your account.",
        "Memory use is off until you switch it on in Settings. While it is on, your check-in notes, kept memories and Companion messages help write your pages and replies.",
        "Check-ins are set to expire after 90 days and are then removed by an automatic clean-up.",
        "Short-lived technical copies used to avoid repeating a request expire after 24 hours. An export link expires after 15 minutes.",
        "After you delete your account we keep a record that the deletion happened, with a scrambled form of your sign-in reference so that the deleted account is not created again by accident. How long this record is kept is still to be decided.",
        "A deletion request sent by email from our account deletion web page is kept with the email address it came from. How long it is kept is still to be decided.",
        BACKUP_PURGE_STATEMENT,
      ],
    },
    {
      id: "rights",
      heading: "Your choices and rights",
      bullets: [
        "Export: You, then Your data, then Export my data. You receive a JSON file of what you entered and saved. Internal working values, safety records and usage counts are not included.",
        "Correct: change your profile, birth details, people and memories in the app.",
        "Delete items: memories, echoes, people you added and birth details can be deleted in the app. A single check-in or conversation can be deleted in History. Deleting a conversation also erases the notes on your reports about its replies.",
        "Delete everything: You, then Your data, then Delete my account. You can also ask by email, as our account deletion web page explains.",
        `Ask or complain: contact us ${CONTACT}. You may also complain to the privacy regulator where you live.`,
      ],
    },
    {
      id: "children",
      heading: "Children",
      paragraphs: ["PeerMindful is for adults aged 18 or over. We check the age from the date of birth. If you believe a child has an account, contact us and we will remove it."],
    },
    {
      id: "security",
      heading: "Security",
      paragraphs: [
        "The release app talks to our service over encrypted connections. Birth details, conversation messages, messages to us and notes on reports are encrypted one field at a time. Each account can reach only its own records. Not everything is encrypted field by field: for example check-in notes, memories and goals rely on the protection of the database and server. No system is perfectly secure.",
      ],
    },
    {
      id: "changes",
      heading: "Changes and contact",
      paragraphs: [`We will change the version and date on this page when it changes, and tell you in the app about important changes. Contact us ${CONTACT}.`],
    },
  ],
};

const terms: LegalDoc = {
  id: "terms",
  title: "Terms of use",
  summary: "The rules for using PeerMindful.",
  sections: [
    { id: "agreement", heading: "Who this is between", paragraphs: [`These terms are between you and ${OPERATOR}. By using PeerMindful you agree to them. The governing law has not been decided yet.`] },
    { id: "age", heading: "Who can use it", paragraphs: ["You must be 18 or over. You must give your own birth date, and keep your sign-in safe."] },
    {
      id: "what",
      heading: "What PeerMindful is and is not",
      paragraphs: [
        "PeerMindful offers prompts for reflection. It is not a doctor, therapist, lawyer or financial adviser, and nothing in it is a diagnosis, a prediction or advice on health, medication, pregnancy, money, legal matters, employment or the outcome of a relationship. You make your own decisions.",
        LEGAL_TIMING_STATEMENT,
        "PeerMindful is not an emergency or crisis service and cannot respond to you in real time. If you are in immediate danger, call your local emergency number. See Support and safety in the app.",
        MEDICAL_NOTICE,
      ],
    },
    { id: "ai", heading: "AI-written text", paragraphs: ["Some text is written by an AI model. It can be wrong, generic or out of place. Check anything important yourself. Use Report this on a page or a reply to tell us when something is not right."] },
    {
      id: "conduct",
      heading: "Using it fairly",
      bullets: [
        "Do not break the law with the service or try to get into other accounts.",
        "Do not probe, overload, copy or reverse engineer the service beyond what the law allows.",
        "Add other people only if you have a good reason to hold their birth details, and tell them where you reasonably can.",
        "Do not use the service to harass or profile anyone.",
      ],
    },
    { id: "yours", heading: "Your content", paragraphs: ["What you write stays yours. You allow us to store and process it only to run the service for you. We do not use it to advertise."] },
    { id: "price", heading: "Price", paragraphs: ["This version has no paid plan or purchase. If that changes, the price and how to cancel will be shown before you pay."] },
    { id: "availability", heading: "Availability and changes", paragraphs: ["The service may change, pause or stop. We will try to give notice of important changes. We may suspend an account that breaks these terms."] },
    { id: "liability", heading: "Responsibility", paragraphs: ["Nothing here removes rights you have under consumer law, or liability that cannot legally be limited. Otherwise the service is provided as it is, and limits on our liability are to be settled with legal advice before launch."] },
    { id: "ending", heading: "Ending", paragraphs: [`You can stop at any time and delete your account in the app. Questions can be sent ${CONTACT}.`] },
  ],
};

const data: LegalDoc = {
  id: "data",
  title: "Your data and permissions",
  summary: "What the app asks your phone for, what stays on it, and how to export or delete your data.",
  sections: [
    {
      id: "permissions",
      heading: "Permissions the Android app uses",
      bullets: [
        "Internet: to reach your account.",
        "Notifications: asked only when you want a reminder or a push notification. You can refuse, and change it in your phone settings. A morning push notification says only that your page is ready. It shows the headline of your daily page, also on your lock screen, only if you switch that on.",
        "Network status: to notice when you are offline, so that changes can wait and be sent later.",
        "Run when the phone starts: so that a reminder you set is put back after a restart.",
        "Keep the phone awake briefly: so that a notification or a sign-in step can finish.",
        "Vibrate: so that a notification can vibrate.",
        "Approximate location: asked only when you tap Use my current location, to suggest your country and name the town you are near. It is read at that moment, used on your phone and not kept. You can refuse and choose your country from a list instead.",
        "Google services: to receive push notifications, to send crash reports unless you switch them off, and to support the checks that keep sign-in safe.",
      ],
      paragraphs: ["The app does not request the microphone, precise or background location, contacts, camera, storage access, fingerprint or face unlock, Wi-Fi details or number badges on the app icon. Searching for a birth place uses a list inside the app. Saving an export opens your phone's own folder picker, and you choose the folder."],
    },
    {
      id: "device",
      heading: "What stays on your phone",
      paragraphs: ["Your sign-in session is kept in secure storage. Settings, unsent text, changes waiting to sync and a copy of recent content are kept in the app's own storage so it works offline. Android backup is turned off for the app. Signing out clears this device and does not delete your account. Reading aloud uses a voice from Amazon Polly, or the voice service on your phone when that is not available."],
    },
    { id: "export", heading: "Export your data", paragraphs: ["Open You, then Your data, then Export my data. Keep the file somewhere safe, because it can contain your private writing and birth details."] },
    {
      id: "delete",
      heading: "Delete your account",
      paragraphs: [
        "In the app, open You, then Your data, then Delete my account, and type DELETE. Your records, including reports you sent with Report this and their notes, are removed from our database straight away and your Firebase sign-in record is removed, which may need you to sign in again first. Uninstalling the app does not delete your account.",
        `If you cannot use the app, the account deletion web page explains how to ask by email from the address you signed in with. A person handles each request within ${DELETION_REQUEST_DAYS} days and may ask you to show that the email address is yours. Nothing is deleted automatically.`,
        `A short record that the deletion happened is kept. ${BACKUP_PURGE_STATEMENT}`,
      ],
    },
    { id: "controls", heading: "Other controls", bullets: ["Personal timing: see, correct or delete birth details.", "What PeerMindful remembers: review, correct and delete memories.", "Echoes: turn Echoes off, which deletes every echo.", `Anything else: contact us ${CONTACT}.`] },
  ],
};

const ai: LegalDoc = {
  id: "ai",
  title: "How PeerMindful uses AI",
  summary: "Which parts are written by AI, what is sent to it and what stays behind.",
  sections: [
    {
      id: "what",
      heading: "Where AI is used",
      paragraphs: ["An AI model writes or helps write your daily page, Companion replies, descriptions of your tendencies and stretches of time, how you and another person may work together, and suggested echoes, which are themes that keep coming up in your notes. Some text is written in advance by people and shown when the model is not used or its answer is refused."],
    },
    {
      id: "sent",
      heading: "What is sent",
      bullets: [
        "Daily page: your chosen priorities, active goals and next steps, recent check-in information, short plain descriptions of your current stretch and tendencies, the weekday and any public holiday, recent page headings so they are not repeated, and counts of whether pages fitted. Kept memories, check-in notes and recent Companion messages are included only when memory use is switched on for your account.",
        "Companion: the message you send, up to a few of your recent messages in that conversation, your goals and priorities and, when memory use is on, kept memories and recent check-ins.",
        "Time travel, when you open a past or future date: your priorities, goals, check-in information and the plain description of that date. Check-in notes are included only when memory use is on.",
        "Echoes, only if you turn them on: recent check-ins and notes, your Companion messages, kept memories and goals.",
        "Descriptions of you, and of you with another person: short plain themes and the type of relationship.",
      ],
    },
    {
      id: "not-sent",
      heading: "What is not sent",
      paragraphs: [
        "Your birth date, birth time and birth place, and those of people you add, are not sent. The descriptions that depend on them are worked out on our server first. Your email address, profile name and account reference are not sent. Other people's names are not sent unless you typed them into a message, note, memory or goal.",
      ],
    },
    { id: "how", heading: "How personal timing fits in", paragraphs: [LEGAL_TIMING_STATEMENT, "The AI model does not calculate anything from your birth details. It only words the plain descriptions it is given."] },
    {
      id: "provider",
      heading: "Provider and region",
      paragraphs: ["Companion messages and personal text are processed by our AI model router, router.helixengine.app. Its data region and terms on retention and training are not yet confirmed.", "Spoken readings are created by Amazon Polly from the text of the page."],
    },
    { id: "limits", heading: "Limits and your control", paragraphs: ["AI text can be wrong. Answer Fits or Not me, correct or delete memories and echoes, use Report this on a page or a reply, or contact us. Messages that suggest you may be in danger are answered with fixed safety information instead of a model reply."] },
  ],
};

export const LEGAL_DOCS: Readonly<Record<LegalDocId, LegalDoc>> = { privacy, terms, data, ai };
export const LEGAL_DOC_IDS: readonly LegalDocId[] = ["privacy", "terms", "data", "ai"];

export const LEGAL_DOC_FILES: Readonly<Record<LegalDocId, string>> = {
  privacy: "PRIVACY_POLICY.md",
  terms: "TERMS_OF_USE.md",
  data: "DATA_AND_PERMISSIONS.md",
  ai: "HOW_WE_USE_AI.md",
};

export function legalMarkdown(doc: LegalDoc): string {
  const out = [`# ${doc.title}`, "", `Version ${LEGAL_VERSION}. Last updated ${LEGAL_LAST_UPDATED}.`, "", `> ${LEGAL_DRAFT_NOTICE}`, "", doc.summary];
  for (const s of doc.sections) {
    out.push("", `## ${s.heading}`);
    for (const p of s.paragraphs ?? []) out.push("", p);
    if (s.bullets) out.push("", ...s.bullets.map((b) => `- ${b}`));
  }
  return `${out.join("\n")}\n`;
}
