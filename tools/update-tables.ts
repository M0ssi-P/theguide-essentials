// The weekly Table update (.github/workflows/table-updates.yml): brings every published Table language up to
// branham.org's version.
//   node tools/update-tables.ts --check   which languages are behind; public endpoints only, no secrets
//   node tools/update-tables.ts           updates them (needs the R2_* secrets); LANGS=eng,swa limits the run
// A language behind by several versions catches up through every jump file in between; when branham.org no longer
// lists the jump files that far back (or they don't line up), the language is rebuilt in full instead.
import 'dotenv/config'
import * as fsp from 'node:fs/promises'
import Table from '../src/provider/vgr/table.ts'
import { fetchCatalog, initTable, JobError, updateTable } from '../src/db/table/jobs.ts'

const STORE = 'https://theguide-file-store.vrg-theguide.workers.dev'

async function json(url: string): Promise<any> {
    const r = await fetch(url)
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`)
    return r.json()
}

const table = new Table()
const catalog = await fetchCatalog(table)
const only = (process.env.LANGS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
const published: string[] = (await json(`${STORE}/table/db/list/table`)).ids
const ids = only.length ? published.filter((id) => only.includes(id)) : published

const behind: string[] = []
for (const id of ids) {
    const entry = catalog[id]
    const mine = (await json(`${STORE}/table/db/latest/table/${id}`).catch(() => null))?.source?.version ?? 0
    if (!entry) console.log(`${id}: not in branham.org's catalog, skipped`)
    else if (mine >= entry.version) console.log(`${id}: up to date (version ${mine})`)
    else { console.log(`${id}: version ${mine}, branham.org has ${entry.version}`); behind.push(id) }
}

if (process.argv.includes('--check')) {
    if (process.env.GITHUB_OUTPUT) await fsp.appendFile(process.env.GITHUB_OUTPUT, `behind=${behind.join(',')}\n`)
    process.exit(0)
}

let failed = 0
for (const id of behind) {
    const lang = table.getAllLanguages().find((l) => l.iso63903 === id)?.iso63901
    if (!lang) { console.error(`${id}: no such language`); failed++; continue }
    try {
        console.log(`${id}:`, await updateTable(lang, { catalog }))
    } catch (e) {
        if (e instanceof JobError && e.status === 409) {
            console.log(`${id}: ${e.message}; rebuilding it in full`)
            try { console.log(`${id}: rebuilt`, await initTable(lang, catalog)) } catch (e2) { console.error(`${id}: rebuild failed`, e2); failed++ }
        } else { console.error(`${id}: update failed`, e); failed++ }
    }
}
process.exit(failed ? 1 : 0)
