// The new client chat. Pass { testing: true } to run it without sending anything to Maria.
//   { message, history }            -> { answer, request? }
//   { action: "send", request }     -> { ok, answer }
import {
  CARD_REPLY, FORM_REPLY, REQUEST_TOOL, TROUBLE, chatPrompt, checkRequest, emergencyReply, guardReply
} from "./chat-rules.js";
import { CONTACT_EMAIL, CONTACT_PHONE } from "./chef-maria-knowledge.js";
import { jsonResponse, saveLead } from "./leads.js";
import { processNewLead } from "./auto-proposal.js";

const MAX_MESSAGE = 1500;

export async function handleChat({ request, env, waitUntil }, { testing = false } = {}) {
  // Only this website's own pages may use the chat.
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) {
    return jsonResponse({ ok: false, answer: TROUBLE }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, answer: TROUBLE }, 400);
  }

  return body?.action === "send" ? send(body, env, waitUntil, testing) : talk(body, env);
}

async function talk(body, env) {
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!message) return jsonResponse({ answer: "How can I help you?" });
  if (message.length > MAX_MESSAGE) {
    return jsonResponse({ answer: "That message is a little long for me. Could you send it in shorter parts?" });
  }

  const emergency = emergencyReply(message);
  if (emergency) return jsonResponse({ answer: emergency });
  if (!env.OPENAI_API_KEY) return jsonResponse({ answer: FORM_REPLY, form: true });

  // The history comes from the visitor's browser, so only plain chat turns are kept.
  const history = (Array.isArray(body.history) ? body.history : [])
    .filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string")
    .slice(-40)
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE) }));
  const clientWords = [...history.filter((m) => m.role === "user").map((m) => m.content), message].join(" ");
  const messages = [{ role: "system", content: chatPrompt() }, ...history, { role: "user", content: message }];

  try {
    for (let round = 0; round < 3; round += 1) {
      const reply = await askAI(env, messages);
      const calls = reply?.tool_calls || [];

      if (!calls.length) {
        const answer = guardReply(reply?.content, clientWords);
        if (!answer) break;
        return jsonResponse({ answer });
      }

      messages.push(reply);
      for (const call of calls) {
        let details = {};
        try { details = JSON.parse(call.function.arguments); } catch { /* reported as missing details below */ }
        const result = checkRequest(details);
        if (result.ok) return jsonResponse({ answer: CARD_REPLY, request: result.request });
        messages.push({ role: "tool", tool_call_id: call.id, content: `Not ready. ${result.problems.join(" ")}` });
      }
    }
  } catch (error) {
    console.error("Chat failed:", error.message);
  }
  // The client can still reach Maria when the AI is down.
  return jsonResponse({ answer: FORM_REPLY, form: true });
}

async function askAI(env, messages) {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: env.CHAT_MODEL || "gpt-4o-mini",
      temperature: 0.4,
      max_tokens: 500,
      messages,
      tools: [{ type: "function", function: REQUEST_TOOL }]
    }),
    signal: AbortSignal.timeout(25000)
  });
  if (!response.ok) throw new Error(`AI service returned ${response.status}`);
  return (await response.json()).choices?.[0]?.message;
}

async function send(body, env, waitUntil, testing) {
  const { ok, request, fields } = checkRequest(body.request);
  if (!ok) {
    return jsonResponse({ ok: false, fields, answer: `Please check: ${[...new Set(fields)].join(", ")}. Chef Maria needs at least one month's notice and cooks in person in South Florida.` }, 400);
  }

  if (testing) return jsonResponse({ ok: true, answer: "Test page: nothing was sent to Chef Maria. On the real chat, she would now have this request." });

  const thanks = "Thank you! Chef Maria has your request. She'll reply personally about availability, menu and price. This isn't a confirmed booking yet.";
  const question = request.service === "Question for Chef Maria";

  if (await sentAlready(env, request)) return jsonResponse({ ok: true, answer: thanks });

  const saved = await saveLead(env, {
    source: "website_chat",
    name: request.name,
    email: request.email,
    phone: request.phone,
    eventDate: request.date,
    eventTime: request.time,
    guestCount: request.guests,
    serviceType: request.service,
    eventType: request.occasion,
    location: request.location,
    cuisine: "",
    menuPreferences: request.menu,
    dietaryRestrictions: request.dietary,
    message: request.message
  });
  const emailed = await emailMaria(env, request);

  if (!saved.stored && !emailed) {
    return jsonResponse({
      ok: false,
      answer: `Your request did NOT go through. Please try again, or contact Chef Maria at ${CONTACT_PHONE} or ${CONTACT_EMAIL}.`
    }, 502);
  }

  if (saved.stored && !emailed && saved.id) {
    await env.DB.prepare("UPDATE leads SET email_delivery_status = 'failed' WHERE id = ?").bind(saved.id).run()
      .catch((error) => console.error("Could not mark the email as failed:", error.message));
  }

  // Draft a proposal for Maria to review, as the website form does. The proposal
  // writer has no rules for online classes or general questions.
  if (saved.id && !question && request.service !== "Online Class" && typeof waitUntil === "function") {
    waitUntil(processNewLead(env, saved.id).catch((error) => console.error("Proposal draft failed:", error)));
  }

  return jsonResponse({ ok: true, answer: question ? "Thank you! Chef Maria has your message and will reply personally." : thanks });
}

// A second tap, or a retry after a slow connection, must not create a second lead.
async function sentAlready(env, r) {
  if (!env.DB) return false;
  try {
    const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const row = await env.DB.prepare(
      `SELECT id FROM leads WHERE source = 'website_chat' AND created_at > ? AND name = ? AND email = ? AND phone = ?
       AND event_date = ? AND event_time = ? AND guest_count = ? AND service_type = ? AND event_type = ? AND location = ?
       AND menu_preferences = ? AND dietary_restrictions = ? AND message = ?`
    ).bind(since, r.name, r.email, r.phone, r.date, r.time, r.guests, r.service, r.occasion, r.location, r.menu, r.dietary, r.message).first();
    return Boolean(row);
  } catch {
    return false;
  }
}

async function emailMaria(env, r) {
  if (!env.RESEND_API_KEY) return false;
  const rows = [
    ["Service", r.service], ["Name", r.name], ["Email", r.email], ["Phone", r.phone], ["Date", r.date], ["Time", r.time],
    ["Guests", r.guests], ["Location", r.location], ["Occasion", r.occasion], ["Food ideas", r.menu],
    ["ALLERGIES / DIETARY NEEDS", r.dietary], ["Message", r.message]
  ].filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`);

  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "Chef Maria Website <bookings@mariaprivatechef.com>",
        to: [env.CHEF_MARIA_EMAIL || CONTACT_EMAIL],
        ...(r.email ? { reply_to: r.email } : {}),
        subject: `New Chef Maria inquiry from ${r.name}`,
        text: `NEW REQUEST FROM THE WEBSITE CHAT\n\n${rows.join("\n")}\n\nThe client has been told this is not a confirmed booking.`
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) console.error("Email to Maria failed:", response.status);
    return response.ok;
  } catch (error) {
    console.error("Email to Maria failed:", error.message);
    return false;
  }
}
