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
    const role = url.searchParams.get("role");
    if (role !== "sender" && role !== "receiver") {
      return new Response("Invalid role", { status: 400 });
    }

    const peers = this.state.getWebSockets("peer");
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
