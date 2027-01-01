// The private test page, /chat-test. It never emails Maria or saves a lead.
import { handleChat } from "../_shared/client-chat.js";

export const onRequestPost = (context) => handleChat(context, { testing: true });
