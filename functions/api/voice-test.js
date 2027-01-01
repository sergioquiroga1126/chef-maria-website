// Natural voice for the chat test page, from Cloudflare Workers AI.
// Needs a Workers AI binding named AI. Without it, the page uses the phone's own voice.
import { jsonResponse } from "../_shared/leads.js";

const VOICES = {
  en: { model: "@cf/deepgram/aura-2-en", speakers: ["thalia", "luna", "helena", "cora", "aurora", "harmonia", "cordelia", "vesta"] },
  es: { model: "@cf/deepgram/aura-2-es", speakers: ["celeste"] }
};
const MAX_TEXT = 600;   // one chat reply; keeps use inside the free daily amount

export const onRequestGet = ({ env }) => jsonResponse({ ready: Boolean(env.AI), voices: VOICES.en.speakers });

export async function onRequestPost({ request, env }) {
  if (request.headers.get("Origin") !== new URL(request.url).origin) return jsonResponse({ ok: false }, 403);
  if (!env.AI) return jsonResponse({ ok: false }, 503);

  let body;
  try { body = await request.json(); } catch { return jsonResponse({ ok: false }, 400); }
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  const voice = Object.hasOwn(VOICES, body?.lang) ? VOICES[body.lang] : null;
  if (!text || text.length > MAX_TEXT || !voice) return jsonResponse({ ok: false }, 400);

  const speaker = voice.speakers.includes(body.speaker) ? body.speaker : voice.speakers[0];
  try {
    const audio = await env.AI.run(voice.model, { text, speaker, encoding: "mp3" });
    return new Response(audio, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Voice failed:", error.message);   // includes the free daily amount running out
    return jsonResponse({ ok: false }, 502);
  }
}
