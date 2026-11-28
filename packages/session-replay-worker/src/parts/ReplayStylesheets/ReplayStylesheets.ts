import type { ProxyMessage } from '../Proxy/Proxy.ts'

const mapCommandStyles = (method: string | undefined, params: unknown[], map: (value: unknown) => unknown): unknown[] => {
  switch (method) {
    case 'Css.addCssStyleSheet':
    case 'Viewlet.addCss':
    case 'Viewlet.setCss':
      return params.with(1, map(params[1]))
    case 'Viewlet.executeCommands':
    case 'Viewlet.queueCommands':
    case 'Viewlet.sendMultiple': {
      const index = method === 'Viewlet.queueCommands' ? 1 : 0
      const commands = params[index]
      if (!Array.isArray(commands)) return params
      return params.with(
        index,
        commands.map((command) => {
          if (!Array.isArray(command) || typeof command[0] !== 'string') return command
          const [name, ...args] = command
          return [name, ...mapCommandStyles(name, args, map)]
        }),
      )
    }
    case 'Viewlet.patchCss':
      return params.with(3, map(params[3]))
    default:
      return params
  }
}

export const mapMessageStyles = (value: unknown, map: (value: unknown) => unknown): unknown => {
  const data = value as Partial<ProxyMessage> | undefined
  if (!data?.renderer || data.direction !== 'to-renderer' || !Array.isArray(data.message?.params)) return value
  const { message } = data
  const params = mapCommandStyles(message.method, message.params!, map)
  if (params === message.params) return value
  return { ...data, message: { ...message, params } }
}
