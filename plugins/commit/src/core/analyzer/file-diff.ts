/**
 * File diff utilities
 */

import { simpleGit } from "simple-git";

import { resolveDiffFile } from "../contained-path.js";

export interface FileDiff {
  diff: string;
  additions: number;
  deletions: number;
}

/**
 * Get diff for a specific file
 */
export async function getFileDiff(
  cwd: string,
  filePath: string,
): Promise<FileDiff> {
  resolveDiffFile(cwd, filePath);
  const git = simpleGit(cwd);

  // Treat pathspec magic and wildcards as ordinary filename characters.
  const diffOutput = await git.diff(["HEAD", "--", `:(literal)${filePath}`]);

  // Count additions and deletions
  const additions = (diffOutput.match(/^\+(?!\+)/gm) || []).length;
  const deletions = (diffOutput.match(/^-(?!-)/gm) || []).length;

  return {
    diff: diffOutput,
    additions,
    deletions,
  };
}
