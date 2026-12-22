// The Table's two publishing jobs, shared by the server's /init-db and /update-db and by tools/update-tables.ts
// (the weekly GitHub Action). Both upload the database first and its .latest.json pointer last (publishDb), so an
// app never sees a pointer to a file that isn't there yet.
import Database from 'better-sqlite3'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import Table from '../../provider/vgr/table.ts'
import { closeLanguageIndex, openLanguageIndex } from '../../pipeline.ts'
import { createUpdatedAtTrigger } from '../config/update_at_trigger.ts'
import { startTableStatement } from '../config/start_statement.ts'
import { SermonsRepository } from './sermon.ts'
import { downloadDb, getLatestPointer, publishDb, type SourceInfo } from '../../rs/client-r3.ts'
import { buildJumpChain, importFullSermon, indexOnlySermons, readJumpDateCodes, refreshSermons, type JumpFile } from './update.ts'

export const CATALOG_URL = 'https://updater.branham.org/api/table/catalog'

export class JobError extends Error {
    status: number
    constructor(status: number, message: string) { super(message); this.status = status }
}

export async function fetchCatalog(table: Table): Promise<Record<string, SourceInfo>> {
    return table.client.get(CATALOG_URL).then((r) => r.data)
}

function languageOf(table: Table, lang: string) {
    const language = table.getAllLanguages().find((x) => x.iso63901 === lang)
    if (!language?.iso63903) throw new JobError(400, `Unknown lang "${lang}"`)
    return language
}

/** Builds [lang]'s (ISO 639-1, e.g. "en") whole database from branham.org and publishes it. */
export async function initTable(lang: string, catalog?: Record<string, SourceInfo>): Promise<{ version: number }> {
    const table = new Table()
    const language = languageOf(table, lang)
    const checker = (catalog ?? (await fetchCatalog(table)))[language.iso63903!]
    if (!checker) throw new JobError(404, `No catalog entry for ${language.iso63903}`)

    const sermons = await table.getAllSermons(language, lang)
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sermons-db-'))
    const dbPath = path.join(tempDir, `table-${lang}.db`)
    const db = new Database(dbPath)
    const index = await openLanguageIndex({ zipUrl: checker.downloadUrl })
    try {
        startTableStatement(db)
        createUpdatedAtTrigger(db)
        const sermonsRepo = new SermonsRepository(db)
        sermons.push(...(await indexOnlySermons(table, sermons, index, lang)))
        for (const sermon of sermons) {
            console.log(`${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(0)} MB before ${sermon.dateCode}`)
            importFullSermon(sermonsRepo, db, await table.getSermon(sermon, lang, 'KJV', index), lang)
        }
        db.exec(`
            CREATE INDEX IF NOT EXISTS idx_sections_sermon_id ON sections(sermon_id);
            CREATE INDEX IF NOT EXISTS idx_paragraphs_section_id ON paragraphs(section_id);
            CREATE INDEX IF NOT EXISTS idx_lines_paragraph_id ON lines(paragraph_id);
            CREATE INDEX IF NOT EXISTS idx_sermons_language_id ON sermons(language_id);
            ANALYZE;
        `)
        db.close()
        const source = { ...checker }
        delete source['infobaseJumpFiles']
        const res = await publishDb({ kind: 'table', dbPath, source, id: checker.language })
        console.log('Published database to worker:', res)
        return { version: checker.version }
    } finally {
        if (db.open) db.close()
        await closeLanguageIndex(index)
        await fsp.rm(tempDir, { recursive: true, force: true })
    }
}

export type UpdateResult =
    | { status: 'up-to-date'; version: number }
    | { status: 'success'; from: number; to: number; changed: number; added: number; missing: string[]; dbPath?: string }

/**
 * Brings [lang]'s published database up to branham.org's version through every jump file in between, in order (a
 * database several weeks behind takes them all at once). Throws JobError 409 when the chain is broken: rebuild then.
 */
export async function updateTable(lang: string, opts: { dryRun?: boolean; redo?: boolean; catalog?: Record<string, SourceInfo> } = {}): Promise<UpdateResult> {
    const table = new Table()
    const language = languageOf(table, lang)
    const entry = (opts.catalog ?? (await fetchCatalog(table)))[language.iso63903!]
    if (!entry) throw new JobError(404, `No catalog entry for ${language.iso63903}`)

    const pointer = await getLatestPointer('table', entry.language)
    if (!pointer?.source) throw new JobError(404, 'No published DB, run /init-db first')
    // redo: applies the latest jump file again over a database already at that version (to repair a bad run)
    const fromVersion = opts.redo && pointer.source.version >= entry.version ? entry.version - 1 : pointer.source.version
    if (fromVersion >= entry.version) return { status: 'up-to-date', version: fromVersion }

    const chain = buildJumpChain((entry.infobaseJumpFiles ?? []) as JumpFile[], fromVersion, entry.version)
    if (!chain) throw new JobError(409, `No jump chain from ${fromVersion} to ${entry.version}, run /init-db`)

    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sermons-update-'))
    const dbPath = path.join(tempDir, `table-${lang}.db`)
    let db: Database.Database | null = null
    let index: Awaited<ReturnType<typeof openLanguageIndex>> | null = null
    try {
        const dateCodes = new Set<string>()
        for (const jump of chain) {
            const data = await table.client.get(jump.downloadUrl, { responseType: 'arraybuffer' }).then((r) => new Uint8Array(r.data))
            const codes = await readJumpDateCodes(data, path.join(tempDir, `jump-${jump.version}.db`))
            codes.forEach((c) => dateCodes.add(c))
        }

        await downloadDb('table', entry.language, dbPath)
        db = new Database(dbPath)
        index = await openLanguageIndex({ zipUrl: entry.downloadUrl })

        const sermons = await table.getAllSermons(language, lang)
        sermons.push(...(await indexOnlySermons(table, sermons, index, lang, dateCodes)))
        const counts = await refreshSermons(db, table, sermons, dateCodes, lang, index)
        console.log(`Updated ${fromVersion} -> ${entry.version}:`, counts)
        db.close()

        if (!opts.dryRun) {
            const source = { ...entry }
            delete source['infobaseJumpFiles']
            await publishDb({ kind: 'table', dbPath, source, id: entry.language })
        }
        return { status: 'success', from: fromVersion, to: entry.version, ...counts, ...(opts.dryRun ? { dbPath } : {}) }
    } finally {
        if (db?.open) db.close()
        if (index) await closeLanguageIndex(index)
        // dry run keeps the updated db for inspection
        if (!opts.dryRun) await fsp.rm(tempDir, { recursive: true, force: true })
    }
}
