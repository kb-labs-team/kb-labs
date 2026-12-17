import { defineCommand, useActivity } from '@kb-labs/sdk'

export default defineCommand({
  id: 'journey:activity-publish',
  description: 'Exercise the native Activity API',
  handler: {
    async execute(ctx, input) {
      const { operation, marker, id } = input.flags
      const activity = useActivity()
      if (operation === 'denied') {
        // A caller-supplied source or project must never grant publication rights.
        return { ok: true, result: await ctx.platform.activity.create({
          title: marker, requestKey: marker, source: '@kb-labs/e2e-activity-publisher', projectId: id,
        }) }
      }
      if (!activity) throw new Error('Native Activity is unavailable')
      if (operation === 'create') {
        const root = await activity.create({ title: marker, requestKey: marker + '-root' })
        const updated = await activity.update({
          id: root.id, expectedVersion: root.version, requestKey: marker + '-progress',
          patch: { progress: { message: 'Fixture progress' } },
        })
        const read = await ctx.platform.activity.read(root.id)
        return { ok: true, result: { root: updated, read } }
      }
      if (operation === 'finish') {
        const read = await activity.read(id)
        const root = read.record
        const child = await activity.create({ title: marker + ' child', parentId: id, requestKey: marker + '-child' })
        const completedChild = await activity.update({
          id: child.id, expectedVersion: child.version, requestKey: marker + '-child-done',
          patch: { status: 'completed', outcome: 'completed', summary: 'Child finished' },
        })
        const completedRoot = await activity.update({
          id, expectedVersion: root.version, requestKey: marker + '-root-done',
          patch: { status: 'completed', outcome: 'completed', summary: 'Root finished' },
        })
        return { ok: true, result: { root: completedRoot, child: completedChild } }
      }
      if (operation === 'open') {
        return { ok: true, result: await activity.openInteraction({
          activityId: id, kind: 'text', prompt: 'Enter fixture answer',
          inputSchema: { type: 'string', minLength: 1 }, requestKey: marker + '-request',
        }) }
      }
      if (operation === 'collect') {
        const answers = await activity.pullAnswers({ id })
        const receipt = answers.records.find(item => item.interactionId === id)
        if (!receipt) throw new Error('Answer receipt unavailable')
        const acknowledged = await activity.acknowledgeInteraction(id, 'acknowledged', marker + '-ack')
        return { ok: true, result: { receipt, acknowledged } }
      }
      if (operation === 'event') {
        return { ok: true, result: await activity.publishEvent({
          type: 'fixture.changed', summary: marker, activityId: id, requestKey: marker,
        }) }
      }
      if (operation === 'update-foreign') {
        return { ok: true, result: await activity.update({
          id, expectedVersion: Number(marker), requestKey: 'foreign-update-' + id,
          patch: { summary: 'Unauthorized update' },
        }) }
      }
      if (operation === 'inspect') {
        const live = await activity.snapshot({ view: 'live', pageSize: 200 })
        const history = await activity.snapshot({ view: 'history', pageSize: 200 })
        const children = await activity.children(id, { pageSize: 200 })
        const changes = await activity.changes(marker, 200)
        return { ok: true, result: { live, history, children, changes } }
      }
      if (operation === 'history') {
        return { ok: true, result: await activity.snapshot({ view: 'history', pageSize: 200 }) }
      }
      if (operation === 'snapshot') {
        return { ok: true, result: await activity.snapshot({ view: 'live', pageSize: 200 }) }
      }
      if (operation === 'children') return { ok: true, result: await activity.children(id, { pageSize: 200 }) }
      if (operation === 'changes') return { ok: true, result: await activity.changes(marker, 200) }
      if (operation === 'observe') {
        return { ok: true, result: await activity.snapshot({
          view: 'live', filters: { source: '@kb-labs/e2e-activity-publisher' }, pageSize: 200,
        }) }
      }
      if (operation === 'read') return { ok: true, result: await activity.read(id) }
      if (operation === 'attach') {
        return { ok: true, result: await activity.create({ title: marker, parentId: id, requestKey: marker }) }
      }
      throw new Error('Unknown fixture operation')
    },
  },
})
