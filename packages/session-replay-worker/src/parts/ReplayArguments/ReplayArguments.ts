import type { ProxyMessage } from '../Proxy/Proxy.ts'

/**
Zero-based argument index after the method name, keyed by renderer command.
*/
export type ArgumentPositions = Readonly<Record<string, number>>

const batchIndex: Readonly<Record<string, number>> = {
  'Viewlet.executeCommands': 0,
  'Viewlet.queueCommands': 1,
  'Viewlet.sendMultiple': 0,
}

const mapCommandArguments = (
  method: string | undefined,
  params: unknown[],
  positions: ArgumentPositions,
  map: (value: unknown) => unknown,
): unknown[] => {
  if (method === undefined) return params
  if (Object.hasOwn(positions, method)) {
    const index = positions[method]
    return index < params.length ? params.with(index, map(params[index])) : params
  }
  if (!Object.hasOwn(batchIndex, method)) return params
  const index = batchIndex[method]
  const commands = params[index]
  if (!Array.isArray(commands)) return params
  return params.with(
    index,
    commands.map((command) => {
      if (!Array.isArray(command) || typeof command[0] !== 'string') return command
      const [name, ...args] = command
      return [name, ...mapCommandArguments(name, args, positions, map)]
    }),
  )
}

/**
Maps selected arguments of renderer commands in a recorded message, including commands nested in
`Viewlet.queueCommands`, `Viewlet.sendMultiple` and `Viewlet.executeCommands` batches, in order.
Returns the original message when nothing applies; never mutates it.
*/
export const mapMessageArguments = (value: unknown, positions: ArgumentPositions, map: (value: unknown) => unknown): unknown => {
  const data = value as Partial<ProxyMessage> | undefined
  if (!data?.renderer || data.direction !== 'to-renderer' || !Array.isArray(data.message?.params)) return value
  const { message } = data
  const params = mapCommandArguments(message.method, message.params!, positions, map)
  if (params === message.params) return value
  return { ...data, message: { ...message, params } }
}
