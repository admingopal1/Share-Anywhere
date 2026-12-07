export class TransferRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }
    const url = new URL(request.url);
    if (url.pathname === "/_turn-authorization" && request.method === "POST") {
      const peers = this.state.getWebSockets("peer");
      if (peers.length < 1 || peers.length > 2) return Response.json({ error: "room-not-active" }, { status: 404 });
      const issued = (await this.state.storage.get("turnCredentialCount")) || 0;
      if (issued >= 4) return Response.json({ error: "room-turn-limit" }, { status: 429 });
      await this.state.storage.put("turnCredentialCount", issued + 1);
      return Response.json({ ok: true });
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }
    const role = url.searchParams.get("role");
    if (role !== "sender" && role !== "receiver") {
      return new Response("Invalid role", { status: 400 });
    }

    const peers = this.state.getWebSockets("peer");
    if (peers.length === 0) await this.state.storage.delete("turnCredentialCount");
    if (role === "sender" && peers.length > 0) {
      return Response.json({ error: "room-full" }, { status: 409 });
    }
    if (role === "receiver" && peers.length === 0) {
      return Response.json({ error: "room-missing" }, { status: 404 });
    }
    if (peers.length >= 2) {
      return Response.json({ error: "room-full" }, { status: 409 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server, ["peer", role]);
    await this.state.storage.setAlarm(Date.now() + 10 * 60 * 1000);

    try {
      server.send(JSON.stringify({ type: role === "sender" ? "waiting" : "joined" }));
      if (role === "receiver") {
        for (const peer of peers) {
          try { peer.send(JSON.stringify({ type: "peer-joined" })); } catch {}
        }
      }
    } catch {}

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, message) {
    if (typeof message !== "string" || message.length > 32768) {
      socket.close(1009, "Message too large");
      return;
    }
    let payload;
    try { payload = JSON.parse(message); } catch {
      socket.close(1003, "Invalid JSON");
      return;
    }
    if (!["offer", "answer", "ice"].includes(payload.type)) return;
    const peers = this.state.getWebSockets("peer");
    for (const peer of peers) {
      if (peer !== socket && peer.readyState === WebSocket.OPEN) {
        try { peer.send(JSON.stringify(payload)); } catch {}
      }
    }
  }

  async webSocketClose(socket) {
    const peers = this.state.getWebSockets("peer");
    for (const peer of peers) {
      if (peer !== socket && peer.readyState === WebSocket.OPEN) {
        try { peer.send(JSON.stringify({ type: "peer-left" })); } catch {}
      }
    }
  }

  async webSocketError(socket) {
    try { socket.close(1011, "Socket error"); } catch {}
  }

  async alarm() {
    for (const peer of this.state.getWebSockets("peer")) {
      try {
        peer.send(JSON.stringify({ type: "room-expired", message: "This sharing code expired. Please create a new one." }));
        peer.close(1000, "Room expired");
      } catch {}
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store"
    };
    if (request.method === "OPTIONS" && url.pathname === "/turn-credentials") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (url.pathname === "/turn-credentials") {
      if (request.method !== "GET") return Response.json({ error: "Method not allowed" }, { status: 405, headers: corsHeaders });
      const code = url.searchParams.get("code") || "";
      if (!/^\\d{6}$/.test(code)) return Response.json({ error: "A six-digit room code is required" }, { status: 400, headers: corsHeaders });
      if (!env.TURNIX_API_TOKEN) return Response.json({ error: "TURN service is not configured" }, { status: 503, headers: corsHeaders });
      const id = env.ROOMS.idFromName(code);
      const room = env.ROOMS.get(id);
      const authorization = await room.fetch("https://room.internal/_turn-authorization", { method: "POST" });
      if (!authorization.ok) return Response.json({ error: "Sharing room is not active or its TURN request limit was reached" }, { status: authorization.status, headers: corsHeaders });
      const headers = {
        "Authorization": "Bearer " + env.TURNIX_API_TOKEN,
        "Content-Type": "application/json"
      };
      const clientIp = request.headers.get("CF-Connecting-IP");
      if (clientIp) headers["X-TURN-CLIENT-IP"] = clientIp;
      let upstream;
      try {
        upstream = await fetch("https://turnix.io/api/v1/credentials/ice", {
          method: "POST",
          headers,
          body: JSON.stringify({ ttl: 3600, room: code }),
          signal: AbortSignal.timeout(10000)
        });
      } catch {
        return Response.json({ error: "TURN service temporarily unavailable" }, { status: 502, headers: corsHeaders });
      }
      if (!upstream.ok) {
        if (upstream.status === 429) return Response.json({ error: "TURN free monthly usage limit reached. Direct STUN connection will still be attempted; no paid fallback is used." }, { status: 503, headers: corsHeaders });
        return Response.json({ error: "Could not obtain TURN credentials" }, { status: 502, headers: corsHeaders });
      }
      const data = await upstream.json();
      if (!Array.isArray(data.iceServers) || !data.expiresAt) return Response.json({ error: "Invalid TURN service response" }, { status: 502, headers: corsHeaders });
      return Response.json({ iceServers: data.iceServers, expiresAt: data.expiresAt }, { headers: corsHeaders });
    }
    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "Share Anywhere signaling", version: 1 });
    }
    if (url.pathname !== "/signal") return new Response("Share Anywhere signaling service", { status: 200 });
    if (request.headers.get("Upgrade") !== "websocket") return new Response("WebSocket upgrade required", { status: 426 });
    const code = url.searchParams.get("code") || "";
    if (!/^\d{6}$/.test(code)) return new Response("A six-digit room code is required", { status: 400 });
    const id = env.ROOMS.idFromName(code);
    return env.ROOMS.get(id).fetch(request);
  }
};
