import { mapMessageArguments } from '../ReplayArguments/ReplayArguments.ts'

const stylePositions = {
  'Css.addCssStyleSheet': 1,
  'Viewlet.addCss': 1,
  'Viewlet.patchCss': 3,
  'Viewlet.setCss': 1,
}

export const mapMessageStyles = (value: unknown, map: (value: unknown) => unknown): unknown => mapMessageArguments(value, stylePositions, map)
