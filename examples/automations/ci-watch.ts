import type { AutomationContext, AutomationScriptReturn } from 'pulld'

interface FailedRun {
  databaseId: number
  workflowName: string
  headBranch: string
  url: string
}

export default async function ciWatch(ctx: AutomationContext): Promise<AutomationScriptReturn> {
  const runs = await ctx.gh.json<FailedRun[]>([
    'run',
    'list',
    '--status',
    'failure',
    '--limit',
    '5',
    '--json',
    'databaseId,workflowName,headBranch,url',
  ])

  if (runs.length === 0) {
    if (ctx.stateIssue)
      return { closeStateIssue: true, title: 'CI watch: all checks green', body: 'No recent failed workflow runs remain.' }
    return null
  }

  const latest = runs[0]!
  const failedLog = await ctx.gh.text(['run', 'view', String(latest.databaseId), '--log-failed'])

  return {
    prompt: `Triage the recent CI failure in "${latest.workflowName}" on branch "${latest.headBranch}", propose a minimal verified fix PR when practical, and update the tracking issue.`,
    context: {
      failedRuns: runs.map(run => ({
        databaseId: run.databaseId,
        workflowName: run.workflowName,
        headBranch: run.headBranch,
        url: run.url,
      })),
      latestLogTail: failedLog.slice(-8_000),
    },
    allowedOutputs: ['propose_patch', 'upsert_issue', 'comment'],
    priority: 10,
  }
}
