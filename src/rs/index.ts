import { liveRoute } from './live'
export { LiveRoom } from './live'

export interface Env {
    BUCKET: R2Bucket
    ADMIN_TOKEN: string
    LIVE: DurableObjectNamespace
}

const JSON_HEADERS = { 'content-type': 'application/json' }
const CORS_HEADERS = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,HEAD,PUT,DELETE,POST,OPTIONS',
    'access-control-allow-headers':
        'authorization,content-type,if-none-match,range,x-source-meta',
}

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { ...JSON_HEADERS, ...CORS_HEADERS },
    })
}

function notFound(): Response {
    return json({ error: 'not found' }, 404)
}

function unauthorized(): Response {
    return json({ error: 'unauthorized' }, 401)
}

function requireAuth(request: Request, env: Env): Response | null {
    if (!env.ADMIN_TOKEN)
        return json({ error: 'server misconfigured: ADMIN_TOKEN not set' }, 500)
    const auth = request.headers.get('authorization') ?? ''
    if (auth !== `Bearer ${env.ADMIN_TOKEN}`) return unauthorized()
    return null
}

interface FileMeta {
    key: string
    size: number
    etag: string
    uploaded: string
    contentType: string | null
}

function fileMeta(obj: R2Object): FileMeta {
    return {
        key: obj.key,
        size: obj.size,
        etag: obj.httpEtag,
        uploaded: obj.uploaded.toISOString(),
        contentType: obj.httpMetadata?.contentType ?? null,
    }
}

function metaHeaders(obj: R2Object): Headers {
    const headers = new Headers(CORS_HEADERS)
    headers.set('etag', obj.httpEtag)
    headers.set('last-modified', obj.uploaded.toUTCString())
    headers.set('content-length', String(obj.size))
    headers.set('accept-ranges', 'bytes')
    if (obj.httpMetadata?.contentType)
        headers.set('content-type', obj.httpMetadata.contentType)
    return headers
}

async function putFile(
    request: Request,
    env: Env,
    key: string
): Promise<Response> {
    const authErr = requireAuth(request, env)
    if (authErr) return authErr
    if (!request.body) return json({ error: 'empty body' }, 400)

    const contentType =
        request.headers.get('content-type') ?? 'application/octet-stream'
    const obj = await env.BUCKET.put(key, request.body, {
        httpMetadata: { contentType },
    })
    if (!obj) return json({ error: 'upload failed' }, 500)
    return json(fileMeta(obj))
}

async function getFile(
    request: Request,
    env: Env,
    key: string
): Promise<Response> {
    // a Range header ("bytes=1000-") lets the apps resume a download that was cut off
    const wantsRange = request.headers.has('range')
    const obj = await env.BUCKET.get(key, wantsRange ? { range: request.headers } : undefined)
    if (!obj) return notFound()

    const ifNoneMatch = request.headers.get('if-none-match')
    if (ifNoneMatch && ifNoneMatch === obj.httpEtag) {
        return new Response(null, { status: 304, headers: metaHeaders(obj) })
    }
    const headers = metaHeaders(obj)
    const range = obj.range as { offset?: number; length?: number } | undefined
    if (wantsRange && range?.offset !== undefined && range.length !== undefined) {
        headers.set('content-range', `bytes ${range.offset}-${range.offset + range.length - 1}/${obj.size}`)
        headers.set('content-length', String(range.length))
        return new Response(obj.body, { status: 206, headers })
    }
    return new Response(obj.body, { headers })
}

async function headFile(env: Env, key: string): Promise<Response> {
    const obj = await env.BUCKET.head(key)
    if (!obj) return notFound()
    return new Response(null, { headers: metaHeaders(obj) })
}

async function deleteFile(
    request: Request,
    env: Env,
    key: string
): Promise<Response> {
    const authErr = requireAuth(request, env)
    if (authErr) return authErr
    await env.BUCKET.delete(key)
    return json({ deleted: key })
}

function normalizePrefix(prefix: string): string {
    return prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix
}

async function listFolder(env: Env, prefix: string): Promise<Response> {
    const normalized = normalizePrefix(prefix)
    const files: FileMeta[] = []
    const folders = new Set<string>()
    let cursor: string | undefined
    do {
        const page = await env.BUCKET.list({
            prefix: normalized,
            delimiter: '/',
            cursor,
        })
        for (const obj of page.objects) files.push(fileMeta(obj))
        for (const p of page.delimitedPrefixes) folders.add(p)
        cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    return json({ prefix: normalized, folders: [...folders], files })
}

async function deleteFolder(
    request: Request,
    env: Env,
    prefix: string
): Promise<Response> {
    const authErr = requireAuth(request, env)
    if (authErr) return authErr
    const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`

    let deleted = 0
    let cursor: string | undefined
    do {
        const page = await env.BUCKET.list({ prefix: normalized, cursor })
        const keys = page.objects.map((o) => o.key)
        if (keys.length) {
            await env.BUCKET.delete(keys) // R2 accepts up to 1000 keys per delete() call
            deleted += keys.length
        }
        cursor = page.truncated ? page.cursor : undefined
    } while (cursor)

    return json({ deletedPrefix: normalized, deletedCount: deleted })
}

interface FolderManifest {
    prefix: string
    generatedAt: string
    fileCount: number
    totalSize: number
    files: Array<{ key: string; size: number; etag: string }>
}

const MANIFEST_FILENAME = 'manifest.json'

async function folderLatest(env: Env, prefix: string): Promise<Response> {
    const normalized = normalizePrefix(prefix)
    const manifestKey = `${normalized}${MANIFEST_FILENAME}`
    const obj = await env.BUCKET.get(manifestKey)
    if (!obj) return notFound()
    const manifest = JSON.parse(await obj.text()) as FolderManifest
    return json(manifest)
}

const VALID_SEGMENT = /^[a-zA-Z0-9_-]+$/

function dbKeyFor(kind: string, id: string): string {
    return `db/${kind}/${id}.db`
}

function pointerKeyFor(kind: string, id: string): string {
    return `db/${kind}/${id}.latest.json`
}

interface SourceInfo {
    language: string
    version: number
    luceneVersion: string
    downloadSize: number
    downloadSizeUnpacked: number
    downloadUrl: string
    hash: string
}

const SOURCE_INFO_FIELDS: Array<keyof SourceInfo> = [
    'language',
    'version',
    'luceneVersion',
    'downloadSize',
    'downloadSizeUnpacked',
    'downloadUrl',
    'hash',
]

interface LatestPointer {
    key: string
    etag: string
    size: number
    uploadedAt: string
    source?: SourceInfo
}

function parseSourceInfo(request: Request): SourceInfo | undefined {
    const raw = request.headers.get('x-source-meta')
    if (!raw) return undefined

    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch {
        throw new Error('invalid X-Source-Meta header: not valid JSON')
    }
    if (typeof parsed !== 'object' || parsed === null) {
        throw new Error('invalid X-Source-Meta header: expected a JSON object')
    }

    const p = parsed as Record<string, unknown>
    for (const field of SOURCE_INFO_FIELDS) {
        if (p[field] === undefined || p[field] === null) {
            throw new Error(`invalid X-Source-Meta header: missing "${field}"`)
        }
    }

    return {
        language: String(p.language),
        version: Number(p.version),
        luceneVersion: String(p.luceneVersion),
        downloadSize: Number(p.downloadSize),
        downloadSizeUnpacked: Number(p.downloadSizeUnpacked),
        downloadUrl: String(p.downloadUrl),
        hash: String(p.hash),
    }
}

async function publishDb(
    request: Request,
    env: Env,
    kind: string,
    id: string
): Promise<Response> {
    const authErr = requireAuth(request, env)
    if (authErr) return authErr
    if (!VALID_SEGMENT.test(kind) || !VALID_SEGMENT.test(id))
        return json({ error: 'invalid kind or id' }, 400)
    if (!request.body) return json({ error: 'empty body' }, 400)

    let source: SourceInfo | undefined
    try {
        source = parseSourceInfo(request)
    } catch (err) {
        return json({ error: (err as Error).message }, 400)
    }

    const contentType =
        request.headers.get('content-type') ?? 'application/x-sqlite3'
    const key = dbKeyFor(kind, id)

    const obj = await env.BUCKET.put(key, request.body, {
        httpMetadata: { contentType },
    })
    if (!obj) return json({ error: 'upload failed' }, 500)

    const pointer: LatestPointer = {
        key,
        etag: obj.httpEtag,
        size: obj.size,
        uploadedAt: obj.uploaded.toISOString(),
        ...(source ? { source } : {}),
    }

    await env.BUCKET.put(pointerKeyFor(kind, id), JSON.stringify(pointer), {
        httpMetadata: { contentType: 'application/json' },
    })

    return json(pointer)
}

async function getLatestPointer(
    env: Env,
    kind: string,
    id: string
): Promise<LatestPointer | null> {
    const obj = await env.BUCKET.get(pointerKeyFor(kind, id))
    if (!obj) return null
    return JSON.parse(await obj.text()) as LatestPointer
}

async function dbLatest(env: Env, kind: string, id: string): Promise<Response> {
    if (!VALID_SEGMENT.test(kind) || !VALID_SEGMENT.test(id))
        return json({ error: 'invalid kind or id' }, 400)
    const pointer = await getLatestPointer(env, kind, id)
    if (!pointer) return notFound()
    return json(pointer)
}

async function dbDownload(
    request: Request,
    env: Env,
    kind: string,
    id: string
): Promise<Response> {
    if (!VALID_SEGMENT.test(kind) || !VALID_SEGMENT.test(id))
        return json({ error: 'invalid kind or id' }, 400)
    const pointer = await getLatestPointer(env, kind, id)
    if (!pointer) return notFound()
    return request.method === 'HEAD'
        ? headFile(env, pointer.key)
        : getFile(request, env, pointer.key)
}

async function dbKinds(env: Env): Promise<Response> {
    const kinds = new Set<string>()
    let cursor: string | undefined
    do {
        const page = await env.BUCKET.list({
            prefix: 'db/',
            delimiter: '/',
            cursor,
        })
        for (const p of page.delimitedPrefixes) {
            const kind = p.slice('db/'.length, -1)
            if (kind) kinds.add(kind)
        }
        cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    return json({ kinds: [...kinds].sort() })
}

async function dbList(env: Env, kind: string): Promise<Response> {
    if (!VALID_SEGMENT.test(kind)) return json({ error: 'invalid kind' }, 400)
    const prefix = `db/${kind}/`
    const ids = new Set<string>()
    let cursor: string | undefined
    do {
        const page = await env.BUCKET.list({ prefix, cursor })
        for (const obj of page.objects) {
            const rest = obj.key.slice(prefix.length)
            let id: string | null = null
            if (rest.endsWith('.db.gz')) id = rest.slice(0, -'.db.gz'.length)
            else if (rest.endsWith('.db')) id = rest.slice(0, -'.db'.length)
            if (id) ids.add(id)
        }
        cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    return json({ kind, ids: [...ids].sort() })
}

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        const { pathname } = new URL(request.url)
        const method = request.method.toUpperCase()

        if (method === 'OPTIONS')
            return new Response(null, { headers: CORS_HEADERS })

        try {
            // read-along over the internet: one WebSocket room per join code
            if (pathname.startsWith('/live/') && method === 'GET')
                return await liveRoute(request, env, pathname.slice('/live/'.length))

            if (pathname === '/table/db/kinds' && method === 'GET')
                return await dbKinds(env)

            if (pathname.startsWith('/table/db/list/') && method === 'GET') {
                const kind = decodeURIComponent(
                    pathname.slice('/table/db/list/'.length)
                )
                return await dbList(env, kind)
            }

            if (
                pathname.startsWith('/table/db/publish/') &&
                method === 'POST'
            ) {
                const [kind, id] = decodeURIComponent(
                    pathname.slice('/table/db/publish/'.length)
                ).split('/')
                if (!kind || !id)
                    return json(
                        { error: 'expected /table/db/publish/<kind>/<id>' },
                        400
                    )
                return await publishDb(request, env, kind, id)
            }
            if (pathname.startsWith('/table/db/latest/') && method === 'GET') {
                const [kind, id] = decodeURIComponent(
                    pathname.slice('/table/db/latest/'.length)
                ).split('/')
                if (!kind || !id)
                    return json(
                        { error: 'expected /table/db/latest/<kind>/<id>' },
                        400
                    )
                return await dbLatest(env, kind, id)
            }
            if (
                pathname.startsWith('/table/db/download/') &&
                (method === 'GET' || method === 'HEAD')
            ) {
                const [kind, id] = decodeURIComponent(
                    pathname.slice('/table/db/download/'.length)
                ).split('/')
                if (!kind || !id)
                    return json(
                        { error: 'expected /table/db/download/<kind>/<id>' },
                        400
                    )
                return await dbDownload(request, env, kind, id)
            }

            if (pathname.startsWith('/folders/')) {
                const rest = decodeURIComponent(
                    pathname.slice('/folders/'.length)
                )
                if (rest.endsWith('/latest') && method === 'GET') {
                    const prefix = rest.slice(0, -'/latest'.length)
                    return await folderLatest(env, prefix)
                }
                if (method === 'GET') return await listFolder(env, rest)
                if (method === 'DELETE')
                    return await deleteFolder(request, env, rest)
            }

            if (pathname.startsWith('/files/')) {
                const key = decodeURIComponent(pathname.slice('/files/'.length))
                if (!key) return notFound()
                if (method === 'PUT') return await putFile(request, env, key)
                if (method === 'GET') return await getFile(request, env, key)
                if (method === 'HEAD') return await headFile(env, key)
                if (method === 'DELETE')
                    return await deleteFile(request, env, key)
            }

            return notFound()
        } catch (err) {
            return json({ error: String(err) }, 500)
        }
    },
}
