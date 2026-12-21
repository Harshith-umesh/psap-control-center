export interface ForgeProjectUiSettings {
  requiresBuildSource: boolean
  buildSourceLabel: string
  defaultPipeline: string
}

const DEFAULT_SETTINGS: ForgeProjectUiSettings = {
  requiresBuildSource: false,
  buildSourceLabel: 'Pull Request',
  defaultPipeline: 'forge-test-only',
}

export const RHAIIS_UI_SETTINGS: ForgeProjectUiSettings = {
  requiresBuildSource: true,
  buildSourceLabel: 'Build source',
  defaultPipeline: 'forge-full',
}

const LLM_D_UI_SETTINGS: ForgeProjectUiSettings = {
  ...DEFAULT_SETTINGS,
  requiresBuildSource: true,
  buildSourceLabel: RHAIIS_UI_SETTINGS.buildSourceLabel,
}

export function getForgeProjectUiSettings(project: string): ForgeProjectUiSettings {
  if (project === 'rhaiis') return RHAIIS_UI_SETTINGS
  if (project === 'llm_d') return LLM_D_UI_SETTINGS
  return DEFAULT_SETTINGS
}
