/*
 * The Guide's read-along over the internet: one room per four-digit join code, for listeners on mobile data or on
 * public Wi-Fi, where devices can't reach each other directly.
 *
 *   wss://…/live/<code>?role=host&id=<host id>   the presenter's computer; sends {"t":"state",…}
 *   wss://…/live/<code>?role=listen              a listener; sends {"t":"hello",…} and {"t":"ping","at":…}
 *
 * The room passes the host's states to every listener (and keeps the last one for whoever joins next), passes
 * listeners' "hello" reports to the host, and answers pings itself. A second computer using a code that's already
 * live is closed with 4009, so it picks another code. Sockets hibernate between messages, so an idle room costs nothing.
 */

const TAKEN = 4009

export async function liveRoute(request: Request, env: { LIVE: DurableObjectNamespace }, code: string): Promise<Response> {
    if (!/^\d{4}$/.test(code)) return new Response('expected /live/<four digits>', { status: 400 })
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
        return new Response('expected a WebSocket', { status: 426 })
    const room = env.LIVE.get(env.LIVE.idFromName(code))
    return room.fetch(request)
}

export class LiveRoom {
    constructor(private ctx: DurableObjectState, private env: unknown) {}

    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url)
        const role = url.searchParams.get('role') === 'host' ? 'host' : 'listen'
        const id = url.searchParams.get('id') ?? ''
        const pair = new WebSocketPair()
        const [client, server] = Object.values(pair)

        if (role === 'host') {
            for (const old of this.ctx.getWebSockets('host')) {
                const was = old.deserializeAttachment() as { id?: string } | null
                if (was?.id && was.id !== id) {
                    // someone else is live with this code
                    server.accept()
                    server.close(TAKEN, 'code in use')
                    return new Response(null, { status: 101, webSocket: client })
                }
                // the same host reconnecting takes its place back
                old.close(1000, 'replaced')
            }
            this.ctx.acceptWebSocket(server, ['host'])
            server.serializeAttachment({ id, last: null })
        } else {
            this.ctx.acceptWebSocket(server, ['listen'])
            const last = this.lastState()
            if (last) server.send(last)
        }
        return new Response(null, { status: 101, webSocket: client })
    }

    private lastState(): string | null {
        for (const h of this.ctx.getWebSockets('host')) {
            const a = h.deserializeAttachment() as { last?: string | null } | null
            if (a?.last) return a.last
        }
        return null
    }

    async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
        if (typeof message !== 'string' || message.length > 4096) return
        const tags = this.ctx.getTags(ws)
        if (tags.includes('host')) {
            const a = (ws.deserializeAttachment() as { id?: string } | null) ?? {}
            ws.serializeAttachment({ ...a, last: message })
            for (const l of this.ctx.getWebSockets('listen')) {
                try { l.send(message) } catch { /* gone */ }
            }
            return
        }
        if (!tags.includes('listen')) return
        let t = ''
        let at = 0
        try {
            const o = JSON.parse(message)
            t = o.t
            at = Number(o.at) || 0
        } catch { return }
        if (t === 'ping') { ws.send(JSON.stringify({ t: 'pong', at })); return }
        if (t === 'hello')
            for (const h of this.ctx.getWebSockets('host')) {
                try { h.send(message) } catch { /* gone */ }
            }
    }

    async webSocketClose(ws: WebSocket, code: number, reason: string) {
        try { ws.close(code, reason) } catch { /* already closed */ }
    }

    async webSocketError(ws: WebSocket) {
        try { ws.close(1011, 'error') } catch { /* already closed */ }
    }
}
