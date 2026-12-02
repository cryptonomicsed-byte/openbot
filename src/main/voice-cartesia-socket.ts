import WebSocket from "ws";
import type { OpenCartesiaSocket } from "../backend/agent/voice-agent/cartesia-tts";
import { rawDataText } from "./ws-raw-data";

const OPEN_TIMEOUT_MS = 15_000;

export const openCartesiaSocket: OpenCartesiaSocket = (url, apiKey, events) => {
  const socket = new WebSocket(url, { headers: { "X-API-Key": apiKey }, handshakeTimeout: OPEN_TIMEOUT_MS });
  socket.on("open", events.onOpen);
  socket.on("message", (data) => events.onMessage(rawDataText(data)));
  socket.on("unexpected-response", (request, response) => {
    events.onRejected(response.statusCode ?? 0);
    request.destroy();
  });
  socket.on("close", events.onClose);
  socket.on("error", () => {});
  return { send: (text) => socket.send(text), close: () => socket.terminate() };
};
