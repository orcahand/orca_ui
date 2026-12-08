// A campaign's files: where its folder is, every run with its CSVs, which
// runs count, and the way out (the folder, a zip, one table of all runs).
// Nothing here erases: a removed run or campaign moves to a trash folder.

import { useState } from 'react'
import { api } from '../api/rest'
import { useBendStore } from './bendStore'
import { cardLabel, laneProblem, type BendCampaign, type BendRun } from './bendTypes'

const when = (iso: string) => iso.replace('T', ' ').slice(0, 16)

function status(run: BendRun): { text: string; cls: string } {
  if (run.ignored) return { text: 'not counted (set by hand)', cls: 'dim' }
  if (run.valid) return { text: 'counts', cls: 'ok' }
  if (run.stop_reason !== 'done' && run.stop_reason !== 'stopped') return { text: run.stop_detail ?? run.stop_reason ?? 'ended early', cls: 'err' }
  return { text: run.lanes.map((l) => laneProblem(run, l)).find((why) => why !== null) ?? 'too few cycles past the warm-up', cls: 'warn' }
}

export function BendFiles({ campaign, runs, running, laneColor, onError }: {
  campaign: BendCampaign
  runs: BendRun[]
  running: boolean
  laneColor: (key: string) => string
  onError: (e: unknown) => void
}) {
  const { root, defaultRoot, refresh, refreshList } = useBendStore()
  const [folder, setFolder] = useState<string | null>(null)
  const base = `/api/bend/campaigns/${campaign.id}`
  const run = (action: () => Promise<unknown>) => void action().catch(onError)

  const setRoot = (value: string) =>
    run(async () => {
      await api.setBendRoot(value)
      setFolder(null)
      await refreshList()
    })

  return (
    <div className="bend-files">
      <div className="bend-files-head">
        <span className="bend-path" title="this campaign's folder: campaign.json and runs/ with each run's CSV and summary">{campaign.dir}</span>
        <button className="btn btn-secondary" onClick={() => run(() => api.revealBendCampaign(campaign.id))}
          title="open the folder on the computer the bench runs on">
          open folder
        </button>
        <a className="btn btn-secondary" href={`${base}/export.zip`} title="the plan, every run's CSV and summary, and the table below as one archive">
          download all (.zip)
        </a>
        <a className="btn btn-secondary" href={`${base}/summary.csv`} title="one row per run and lane: what was set and what came out">
          table of all runs (.csv)
        </a>
      </div>

      {runs.length === 0 ? (
        <p className="bench-empty">No run in this campaign yet.</p>
      ) : (
        <table className="noload-table bend-runs">
          <thead>
            <tr>
              <th>started</th>
              <th>card</th>
              <th>weight</th>
              <th>cycles</th>
              <th title="share of the weight that friction takes over the whole path, per lane, median after the warm-up">friction, whole path</th>
              <th>status</th>
              <th>note</th>
              <th>files</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {[...runs].reverse().map((r) => {
              const st = status(r)
              return (
                <tr key={r.id} className={r.ignored ? 'bend-ignored' : ''}>
                  <td>{when(r.started)}</td>
                  <td>{cardLabel(r.card)}</td>
                  <td>{r.mass_kg} kg</td>
                  <td>{r.cycles_done}<small> / {r.cycles_planned}</small></td>
                  <td>
                    {r.lanes.map((l) => (
                      <span key={l.lane} className={`bend-lane-value ${l.state === 'ok' ? '' : 'bend-lane-none'}`} style={{ color: laneColor(l.lane) }}
                        title={l.state === 'ok' ? `${l.cycles} cycles kept · ${l.tube || 'tube not named'}${l.liner ? ' · PTFE liner' : ''}` : (laneProblem(r, l) ?? '')}>
                        {l.lane} {l.state === 'out' ? 'out' : l.state !== 'ok' || l.share_pct === null ? '—' : `${l.share_pct.toFixed(1)} %`}
                      </span>
                    ))}
                  </td>
                  <td className={`bend-why ${st.cls}`}>{st.text}</td>
                  <td className="bend-note">
                    <input type="text" defaultValue={r.notes} placeholder="—" key={`${r.id}-${r.notes}`}
                      onBlur={(e) => e.target.value !== r.notes && run(async () => { await api.updateBendRun(campaign.id, r.id, { notes: e.target.value }); await refresh() })}
                      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
                  </td>
                  <td>
                    {r.files.map((f, i) => (
                      <a key={f} href={`${base}/files/${f}`} title={f}>{r.files.length > 1 ? `csv ${i + 1} ` : 'csv '}</a>
                    ))}
                    <a href={`${base}/files/${r.id}.json`} title={`${r.id}.json: the run's settings and per-lane result`}>summary</a>
                  </td>
                  <td className="bend-run-actions">
                    <button className="btn btn-secondary" title={r.ignored ? 'count this run again' : 'keep the files, leave the run out of the checklist and the results'}
                      onClick={() => run(async () => { await api.updateBendRun(campaign.id, r.id, { ignored: !r.ignored }); await refresh() })}>
                      {r.ignored ? 'count' : "don't count"}
                    </button>
                    <button className="btn btn-secondary" title="move this run's files to the campaign's trash folder"
                      onClick={() => window.confirm(`Move run ${r.id} (${cardLabel(r.card)}, ${when(r.started)}) to the campaign's trash folder?`) &&
                        run(async () => { await api.deleteBendRun(campaign.id, r.id); await refresh() })}>
                      remove
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}

      <div className="bend-files-foot">
        <label className="bend-field bend-root" title="where campaigns are kept; an empty box goes back to the default">
          <span>campaigns are kept in</span>
          <input type="text" value={folder ?? root} disabled={running} onChange={(e) => setFolder(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && folder !== null && setRoot(folder)} />
          {folder !== null && folder !== root && (
            <button className="btn btn-primary" onClick={() => setRoot(folder)}>use this folder</button>
          )}
          {root !== defaultRoot && folder === null && (
            <button className="btn btn-secondary" disabled={running} onClick={() => setRoot('')}>back to the default</button>
          )}
        </label>
        <button className="btn btn-secondary" disabled={running}
          onClick={() => window.confirm(`Move campaign "${campaign.name}" and its ${runs.length} run(s) to the _trash folder beside the campaigns?`) &&
            run(async () => { await api.deleteBendCampaign(campaign.id); await refreshList() })}>
          remove this campaign
        </button>
      </div>
    </div>
  )
}
