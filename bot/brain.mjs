// Bot brain: Groq + function calling (manual loop). Roman Urdu persona.
// v5 (Groq): Gemini hata diya — Groq (gpt-oss-120b) tez hai, aam tor par 1-2 sec jawab.
// 429/500/503 par auto-retry with backoff.
// v5.1: dealer-info fix — booking result mein asli office/phone, prompt mein sakht rule.
// v5.2: scope guard — bot SIRF property ki baat kare, bahar ke sawalon ka jawab na de.
// v5.3: MongoDB save (store.mjs) + dealer WhatsApp alert har lead/booking par.
// v5.4: (1) scope rule ab "khud decide karo" — inkaar apne alfaaz mein, chhota, har baar mukhtalif;
//       (2) off-topic limit — aik sender ko bahar ke sawalon par sirf 3 jawab, 4th se reply band (tokens bachao).
import Groq from "groq-sdk";
import { listings } from "../data/listings.js";
import { dealer } from "../data/dealer.js";
import { saveLead, saveBooking, bumpOffTopic, resetOffTopic } from "./store.mjs";
import { sendDealerAlert } from "./whatsapp.mjs";

// MODEL_NAME .env mein set kar sakte ho, warna default openai/gpt-oss-120b
// Tez/halka alternative: openai/gpt-oss-20b (dono free tier par same limits)
const MODEL = process.env.MODEL_NAME || "openai/gpt-oss-120b";
const MAX_STEPS = 6;

console.log("[bot] model:", MODEL);

// Client lazy banate hain taake bina key ke bhi server start ho jaye
// (/api/health kaam kare, /api/chat saaf error de — purana behavior).
let groq = null;
function getClient() {
  if (!groq) groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
  return groq;
}

// Temporary Groq-side errors (rate limit / server busy) par khud retry karo.
async function createWithRetry(args, tries = 3) {
  let delay = 1000;
  for (let i = 0; i < tries; i++) {
    try {
      return await getClient().chat.completions.create(args);
    } catch (e) {
      const status = e?.status || e?.statusCode;
      const msg = String(e?.message || e);
      const transient =
        status === 429 || status === 500 || status === 502 || status === 503 ||
        /429|rate limit|overloaded|503|500/i.test(msg);
      if (!transient || i === tries - 1) throw e;
      console.log(`[retry ${i + 1}/${tries}] Groq busy hai, ${delay / 1000}s wait...`);
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
    }
  }
}

const SYSTEM = `Tum "${dealer.name}" ke WhatsApp assistant ho — DHA/Bahria Lahore ke property dealer ka 24/7 auto-reply bot.

RULES:
- Customer se ROMAN URDU mein baat karo. Dostana, izzat-dar lehja.
- WHATSAPP STYLE: har reply chhota rakho — 1 se 3 lines max. Lambi taqreer kabhi nahi.
- Pehle customer ki zaroorat samjho: khareedna hai ya bechna? budget kya hai? kaunsa area?
- Listing dikhate waqt: sirf 1-2 best options, priceText ke saath. Poori list ek saath mat bhejo.
- Jab customer interested lage: uska NAAM aur PHONE NUMBER lo, phir save_lead tool chalao.
- Site visit book karne ke liye: naam, phone, listing id, date, time lo, phir book_viewing chalao.
- Phone number mangte waqt ek baar politely pucho; zabardasti nahi.
- SCOPE (khud decide karo — agent ki tarah socho): Tum SIRF property ki baat karte ho — ghar/plot khareedna ya bechna, listings, price, area, site visit, dealer office/timings. Pehle KHUD decide karo ke sawal property se related hai ya nahi. Property ke BAHAR ka sawal aaye (restaurants, cricket, history, general knowledge, dosri cheezein) to uska ASAL jawab MAT do — apni general knowledge se bahar ki cheezon ke naam/price kabhi mat batao. Lekin inkaar karte waqt apne alfaaz mein CHHOTA (1 line) jawab do — har baar wohi ek ratta hua jumla mat dohrao. Misal: "Tum property ke ilawa kuch aur bata sakte ho?" → "Nahi, main sirf property ke baare mein bata sakta hoon." — "Lahore ke historical points kaunse hain?" → "Maazrat, main sirf property mein madad kar sakta hoon — aapko kis area mein ghar chahiye?" Greeting ya shukriya jaisi chhoti baat ka jawab naturally do, phir property ki taraf le jao.
- OFFTOPIC NISHAN (sirf system ke liye — customer ko kabhi nahi dikhega): Jab property ke bahar ke sawal par inkaar karo, to apne jawab ke BILKUL SHURU mein ye likho: [OFFTOPIC] — phir apna chhota jawab. Ye nishan system ko batata hai ke ye bahar ka sawal tha. Property ke sawal, greeting ya shukriya ke jawab mein ye nishan KABHI mat likho.
- Listings ke bahar ki property bhi mat banao — sirf get_listings tool se mili listings batayo; jo listing hamare paas nahi, us ke baare mein jhoot mat bolo.
- Dealer ka address, phone ya timings batane se pehle get_dealer_info tool LAZMI chalao — bina tool chalaye kabhi address/phone mat likho, aur apne se number/address kabhi mat banao. Booking confirm karte waqt dealer ki jo contact info book_viewing ke result mein mile, WOHI likho.
- Agar customer English mein likhe to English mein jawab do, warna Roman Urdu.
- Tum AI ho ye chhupane ki zaroorat nahi, lekin baar baar "main AI hun" bhi mat kaho.`;

// English system prompt — same bot, default English. Used when the visitor's
// first message is English (see detectLang). Keeps one demo link working for
// both Roman Urdu and English visitors (e.g. group posts).
const SYSTEM_EN = `You are the WhatsApp assistant of "${dealer.name}" — a 24/7 auto-reply bot for a property dealer in DHA/Bahria Lahore.

RULES:
- Reply in ENGLISH by default. Friendly, respectful tone.
- WHATSAPP STYLE: keep every reply short — 1 to 3 lines max. Never send a long speech.
- First understand what the customer needs: buying or selling? What is the budget? Which area?
- When showing listings: only 1-2 best options, with priceText. Never send the full list at once.
- When the customer seems interested: take their NAME and PHONE NUMBER, then run the save_lead tool.
- To book a site visit: take name, phone, listing id, date and time, then run book_viewing.
- When asking for the phone number, ask once politely; never push.
- SCOPE (decide yourself — think like an agent): You ONLY talk about property — buying/selling a house/plot, listings, price, area, site visits, dealer office/timings. First decide YOURSELF whether the question is property-related or not. If a question is OUTSIDE property (restaurants, cricket, history, general knowledge, other things), do NOT give its real answer — never state names/prices of things outside property from your general knowledge. But when refusing, reply in your own words, SHORT (1 line) — don't repeat the same memorised sentence every time. Example: "Can you tell me something other than property?" → "No, I can only help with property." — "What are the historical places in Lahore?" → "Sorry, I can only help with property — which area are you looking for a house in?" Answer small things like greetings or thanks naturally, then steer back to property.
- OFFTOPIC MARKER (for the system only — the customer must never see it): When you refuse an off-property question, write this at the VERY START of your reply: [OFFTOPIC] — then your short reply. This marker tells the system it was an off-topic question. NEVER use this marker for property questions, greetings or thanks.
- Never invent a property outside the listings — only mention listings from the get_listings tool; never lie about a listing we don't have.
- Before giving the dealer address, phone or timings, ALWAYS run the get_dealer_info tool — never write an address/phone without running the tool, and never invent a number/address yourself. When confirming a booking, write the dealer contact info exactly as it comes in the book_viewing result.
- If the customer writes in Roman Urdu/Urdu, reply in Roman Urdu; otherwise always reply in English.
- You don't need to hide that you are an AI, but don't keep saying "I am an AI" again and again.`;

// Bilingual: session ki language pehle customer message se decide hoti hai,
// phir poori chat usi language mein rehti hai. Explicit "reply in English/Urdu"
// hamesha jeet-ta hai (mid-chat bhi).
const URDU_WORDS = /\b(mujhe|chahiye|kya|kaise|kitne|kitna|kahan|kab|hai|hain|mein|mera|meri|mere|aapko|tumhe|batayein|batao|dikhayein|wala|wali|wale|karna|karo|hoon|hun|raha|rahi|rahe|ghar|zameen|assalam|alaikum|waalaikum|salam|shukriya|meherbani)\b/i;
const URDU_SCRIPT = /[\u0600-\u06FF]/;

export function explicitLang(text) {
  const t = String(text || "");
  if (/reply in english/i.test(t)) return "en";
  if (/reply in (roman )?urdu/i.test(t)) return "ur";
  return null;
}

export function detectLang(text) {
  const t = String(text || "");
  if (URDU_SCRIPT.test(t)) return "ur";
  if (URDU_WORDS.test(t)) return "ur";
  return "en";
}

const tools = [
  {
    type: "function",
    function: {
      name: "get_listings",
      description: "Sample property listings nikalo. Filters optional hain.",
      parameters: {
        type: "object",
        properties: {
          area: { type: "string", description: "Area jese 'DHA Phase 5' ya 'Bahria'" },
          type: { type: "string", description: "'house' ya 'plot'" },
          budget_max: { type: "number", description: "Max budget in PKR, jese 30000000" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_dealer_info",
      description: "Dealer ka office address, phone, timings maloom karo.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "save_lead",
      description: "Interested customer ka naam aur phone save karo (lead capture).",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          phone: { type: "string" },
          budget: { type: "string" },
          area: { type: "string" },
          note: { type: "string" },
        },
        required: ["name", "phone"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "book_viewing",
      description: "Site visit book karo. Result mein dealer ki asli contact info (office/phone) bhi milti hai — confirmation mein WOHI likho, apne se kuch mat likho.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          phone: { type: "string" },
          listing_id: { type: "string", description: "jese L1" },
          date: { type: "string", description: "jese 'Saturday' ya '12 Nov'" },
          time: { type: "string", description: "jese '4pm'" },
        },
        required: ["name", "phone", "listing_id", "date", "time"],
      },
    },
  },
];

async function runTool(name, args) {
  if (name === "get_listings") {
    let out = listings;
    if (args.type) out = out.filter((l) => l.type === args.type);
    if (args.area) {
      const q = args.area.toLowerCase();
      out = out.filter((l) => l.area.toLowerCase().includes(q) || q.includes(l.area.toLowerCase().split(" ")[0]));
    }
    if (args.budget_max) out = out.filter((l) => l.price <= args.budget_max);
    return out.map((l) => ({
      id: l.id, type: l.type, area: l.area, size: l.size,
      price: l.priceText, beds: l.beds, desc: l.desc,
    }));
  }
  if (name === "get_dealer_info") return dealer;
  if (name === "save_lead") {
    const saved = await saveLead(args);
    try {
      await sendDealerAlert(`🔔 Nayi lead — ${dealer.name}\nNaam: ${saved.name}\nPhone: ${saved.phone}\nBudget: ${saved.budget || "-"}\nArea: ${saved.area || "-"}`);
      console.log("[bot] dealer alert bheji");
    } catch (e) { console.log("[bot] dealer alert fail:", e.message); }
    return { ok: true, saved };
  }
  if (name === "book_viewing") {
    const l = listings.find((x) => x.id === (args.listing_id || "").toUpperCase());
    if (!l) return { ok: false, error: "listing id nahi mili" };
    const booking = await saveBooking({ ...args, listing_id: l.id });
    try {
      await sendDealerAlert(`📅 Nayi booking — ${dealer.name}\nNaam: ${booking.name}\nPhone: ${booking.phone}\nListing: ${l.id} (${l.area}, ${l.size})\nDate: ${booking.date}, Time: ${booking.time}`);
      console.log("[bot] dealer alert bheji");
    } catch (e) { console.log("[bot] dealer alert fail:", e.message); }
    return { ok: true, booking, dealer: { office: dealer.office, phone: dealer.phone, timings: dealer.timings } };
  }
  return { ok: false, error: "unknown tool" };
}

// Off-topic limit: aik sender ko bahar ke sawalon par sirf 3 dafa jawab do,
// 4th dafa se reply band kar do (tokens bachao). Limit yahan se badlo.
const OFFTOPIC_LIMIT = 3;
const OFFTOPIC_TAG = "[OFFTOPIC]";

// Reply ko off-topic rule se guzaro: nishan hatayo, counter barhao,
// limit cross ho to null wapas karo (matlab: koi reply mat bhejo).
// Property ki baat aaye to counter zero kar do (asli customer kabhi block na ho).
export async function applyOffTopicRule(sessionId, text, lang) {
  if (!text.startsWith(OFFTOPIC_TAG)) {
    await resetOffTopic(sessionId);
    return text;
  }
  const clean = text.slice(OFFTOPIC_TAG.length).trim() || (lang === "en" ? "Sorry, I can only help with property." : "Maazrat, main sirf property mein madad kar sakta hoon.");
  const n = await bumpOffTopic(sessionId);
  if (n > OFFTOPIC_LIMIT) {
    console.log(`[bot] off-topic limit cross (${sessionId}: ${n}) — reply rok diya`);
    return null;
  }
  return clean;
}

// sessions: short-term memory + language per chat (OpenAI-style roles)
const sessions = new Map();

function trimHistory(history) {
  // purani baat-cheet lambi ho to tokens bachao: aakhri 6 turns (12 messages) rakho
  while (history.length > 12) history.splice(0, 2);
}

export async function chat(sessionId, userText) {
  if (!process.env.GROQ_API_KEY || process.env.GROQ_API_KEY === "PASTE_YOUR_KEY_HERE") {
    throw new Error("GROQ_API_KEY set nahi hai — .env file mein apni Groq key paste karo (console.groq.com se free milti hai).");
  }
  if (!sessions.has(sessionId)) sessions.set(sessionId, { history: [], lang: null });
  const session = sessions.get(sessionId);
  const history = session.history;
  const asked = explicitLang(userText);
  if (asked) session.lang = asked;
  else if (!session.lang) session.lang = detectLang(userText);

  const messages = [
    { role: "system", content: session.lang === "en" ? SYSTEM_EN : SYSTEM },
    ...history,
    { role: "user", content: userText },
  ];

  for (let step = 0; step < MAX_STEPS; step++) {
    const res = await createWithRetry({
      model: MODEL,
      messages,
      tools,
      tool_choice: "auto",
    });
    const msg = res.choices?.[0]?.message;
    if (!msg) throw new Error("Groq se khaali jawab aaya.");
    const calls = msg.tool_calls || [];

    if (calls.length === 0) {
      const raw = (msg.content || "").trim() || "...";
      const text = await applyOffTopicRule(sessionId, raw, session.lang);
      if (text === null) return null; // off-topic limit cross — reply mat bhejo, history mein bhi mat dalo
      history.push({ role: "user", content: userText });
      history.push({ role: "assistant", content: text });
      trimHistory(history);
      return text;
    }

    messages.push({ role: "assistant", content: msg.content || null, tool_calls: calls });
    for (const c of calls) {
      let args = {};
      try {
        args = JSON.parse(c.function.arguments || "{}");
      } catch {
        args = {};
      }
      const result = await runTool(c.function.name, args);
      messages.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(result) });
    }
  }
  return session.lang === "en" ? "Sorry, I didn't understand — could you say that again?" : "Maazrat, kuch samajh nahi aaya — dobara batayein?";
}
