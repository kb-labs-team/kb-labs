// This subprocess runs source directly using Node's TypeScript support.
// eslint-disable-next-line import/extensions
const { DurableDispatchStore } = await import('../../durable-dispatch-store.ts')
const [database, project, dispatch, mode] = process.argv.slice(2)
let store
try {
  for (let attempt = 0; ; attempt++) {
    try {
      store = new DurableDispatchStore(database, project)
      break
    } catch (error) {
      if (mode === 'busy-claim' || ![5, 6].includes(error.errcode) || attempt >= 100) { throw error }
      await new Promise((resolve) => { setTimeout(resolve, 2 + Math.random() * 8) })
    }
  }
  if (mode === 'busy-claim') {
    process.send?.({ ready: true })
    await new Promise((resolve) => { process.once('message', resolve) })
  }
  let claimed
  for (let attempt = 0; ; attempt++) {
    try {
      claimed = store.claim(dispatch, 'registration-a', Date.now())
      break
    } catch (error) {
      if (mode === 'busy-claim' || ![5, 6].includes(error.errcode) || attempt >= 100) { throw error }
      await new Promise((resolve) => { setTimeout(resolve, 2 + Math.random() * 8) })
    }
  }
  process.send?.({ claimed: claimed?.claimId ?? null })
  if (mode === 'hold' && claimed) {
    await new Promise(() => { setInterval(() => {}, 1000) })
  }
} catch (error) {
  if (mode !== 'busy-claim') { throw error }
  process.send?.({ claimed: null, error: String(error) })
} finally {
  store?.close()
}
