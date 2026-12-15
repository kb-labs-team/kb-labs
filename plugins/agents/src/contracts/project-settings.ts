export interface ProjectSkill {
  name: string;
  description: string;
  enabled: boolean;
  source: string;
  tokenEstimate: number;
  content?: string;
}
export interface InstructionFile {
  path: string;
  exists: boolean;
  tokenEstimate: number;
  content?: string;
}
export interface EffectiveInstructions {
  content: string;
  files: InstructionFile[];
  tokenEstimate: number;
}
