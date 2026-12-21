export interface ForgeProjectUiSettings {
  requiresBuildSource: boolean
  buildSourceLabel: string
  defaultPipeline: string
  offersBuildSourceChoices: boolean
}

const DEFAULT_SETTINGS: ForgeProjectUiSettings = {
  requiresBuildSource: false,
  buildSourceLabel: 'Pull Request',
  defaultPipeline: 'forge-test-only',
  offersBuildSourceChoices: false,
}

export const RHAIIS_UI_SETTINGS: ForgeProjectUiSettings = {
  requiresBuildSource: true,
  buildSourceLabel: 'Build source',
  defaultPipeline: 'forge-full',
  offersBuildSourceChoices: true,
}

const LLM_D_UI_SETTINGS: ForgeProjectUiSettings = {
  ...DEFAULT_SETTINGS,
  buildSourceLabel: RHAIIS_UI_SETTINGS.buildSourceLabel,
  offersBuildSourceChoices: true,
}

export function getForgeProjectUiSettings(project: string): ForgeProjectUiSettings {
  if (project === 'rhaiis') return RHAIIS_UI_SETTINGS
  if (project === 'llm_d') return LLM_D_UI_SETTINGS
  return DEFAULT_SETTINGS
}
