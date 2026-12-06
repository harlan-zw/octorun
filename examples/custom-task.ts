import { definePulldPlugin, err, ok } from 'pulld'

export const customIdentityPlugin = definePulldPlugin({
  name: 'example-custom-bot',
  identity: {
    actorLogin: 'example-agent[bot]',
    gitName: 'example-agent[bot]',
    gitEmail: 'example-agent[bot]@users.noreply.github.com',
    disclosure: 'Published by example-agent.',
  },
  profileOverride: {
    protectedPaths: ['deploy/**'],
  },
  authorizeJob(job) {
    if (job.metadata?.riskTier === 'blocked')
      return err({ _tag: 'Authorization', message: 'Blocked by custom risk policy.' })
    return ok(undefined)
  },
  filterProposal(proposal) {
    return ok(proposal)
  },
})
