import {
  startTestServicesPool,
  type AcquireInstanceRequest,
  type InstanceInfo,
  type StartTestServicesPoolOptions,
  type TestServicesClient,
  type TestServicesPool,
} from '@kb-labs/testing-doubles'

export * from '@kb-labs/testing-doubles'

export interface ExternalServicesHandle {
  pool: TestServicesPool
  client: TestServicesClient
  instances: InstanceInfo[]
  byKind: Partial<Record<InstanceInfo['kind'], InstanceInfo>>
  byName: Record<string, InstanceInfo>
  env: Record<string, string>
}

export async function withExternalServices<T>(
  specs: AcquireInstanceRequest[],
  fn: (services: ExternalServicesHandle) => Promise<T>,
  options?: StartTestServicesPoolOptions,
): Promise<T> {
  const seenUnnamedKinds = new Set<InstanceInfo['kind']>()
  const seenNames = new Set<string>()

  for (const spec of specs) {
    const trimmedName = spec.name?.trim()
    if (trimmedName) {
      if (seenNames.has(trimmedName)) {
        throw new Error(`Duplicate external service name "${trimmedName}" in withExternalServices specs`)
      }
      seenNames.add(trimmedName)
    } else {
      if (seenUnnamedKinds.has(spec.kind)) {
        throw new Error(
          `Duplicate unnamed external service of kind "${spec.kind}" in withExternalServices specs; provide unique "name" values for multiple instances of the same kind`,
        )
      }
      seenUnnamedKinds.add(spec.kind)
    }
  }

  const pool = await startTestServicesPool(options)
  const instances: InstanceInfo[] = []
  const byKind: Partial<Record<InstanceInfo['kind'], InstanceInfo>> = {}
  const byName: Record<string, InstanceInfo> = {}
  const env: Record<string, string> = {}

  try {
    for (const spec of specs) {
      const instance = await pool.client.acquire(spec)
      instances.push(instance)
      const isFirstOfKind = !byKind[instance.kind]
      if (isFirstOfKind) {
        byKind[instance.kind] = instance
        Object.assign(env, instance.env)
      }
      const trimmedName = instance.name?.trim()
      if (trimmedName) {
        byName[trimmedName] = instance
      }
    }

    return await fn({
      pool,
      client: pool.client,
      instances,
      byKind,
      byName,
      env,
    })
  } finally {
    await Promise.allSettled(instances.map((inst) => pool.client.release(inst.id)))
    await pool.stop()
  }
}
