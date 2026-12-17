/**
 * Splits a Dockerfile into its build stages, for the contract tests that assert what each stage
 * does (tests/unit/pnpm-pin.spec.ts, tests/unit/dockerfile-cross-build.spec.ts).
 */

/** One build stage: its name, the stage or image it starts from, its platform, and its instructions. */
export interface DockerStage {
  /** The image or the name of the stage after FROM. */
  base: string;
  /** The stage's instruction lines, comment lines left out. */
  body: string;
  /** The name after AS, or `stage <n>` for an unnamed stage. */
  name: string;
  /** The value of `--platform=` on the FROM line, or undefined without one. */
  platform: string | undefined;
}

/**
 * Comment lines are left out of a stage's body, so a comment that mentions pnpm or bcrypt does not
 * count as running it.
 */
export function parseDockerStages(source: string): DockerStage[] {
  const stages: DockerStage[] = [];
  for (const line of source.split('\n')) {
    const from = /^FROM\s+(?:--platform=(\S+)\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      stages.push({ base: from[2], body: '', name: from[3] ?? `stage ${stages.length + 1}`, platform: from[1] });
    } else if (stages.length > 0 && !line.trimStart().startsWith('#')) {
      stages[stages.length - 1].body += `${line}\n`;
    }
  }
  return stages;
}

/** The chain of stages a stage starts from, the stage itself first. */
export function stageLineage(stages: DockerStage[], stage: DockerStage): DockerStage[] {
  const lineage: DockerStage[] = [];
  let current: DockerStage | undefined = stage;
  while (current && !lineage.includes(current)) {
    lineage.push(current);
    const base = current.base;
    current = stages.find((s) => s.name === base);
  }
  return lineage;
}

/** Whether a stage runs a pnpm command. The derive-line installs pnpm with npm; it does not run it. */
export function runsPnpm(stage: DockerStage): boolean {
  return /(^|[\s;&|(])pnpm\s/m.test(stage.body);
}
