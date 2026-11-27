// Bundled SkillProvider over `ctx.skills` matching `@deepseek-ai/dsh-skill-office`.
// Registers all 6 workflow/writing/docx/plot/visio/division skills with expanded local script paths.

import fs from 'node:fs/promises';
import path from 'node:path';

export const BUNDLED_SKILL_NAMES = Object.freeze([
  'formation-pipeline',
  'multi-agent-division',
  'speak-human',
  'cn-academic-docx',
  'sci-plot',
  'visio-figure',
]);

let cachedSkillRank = null;
async function getBundledSkillRank() {
  if (cachedSkillRank !== null) return cachedSkillRank;
  try {
    const mod = await import('@deepseek-ai/dsh-skill');
    if (typeof mod?.BUNDLED_SKILL_RANK === 'number') {
      cachedSkillRank = mod.BUNDLED_SKILL_RANK;
      return cachedSkillRank;
    }
  } catch {
    /* fallback outside DSH runtime */
  }
  cachedSkillRank = 600;
  return cachedSkillRank;
}

export function parseSkillFrontmatter(markdown) {
  const text = String(markdown || '').replace(/^\uFEFF/, '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) {
    return { name: '', description: '', body: text.trim() };
  }
  const fm = m[1];
  const body = m[2].trim();
  const nameMatch = fm.match(/^name:\s*(.+?)\s*$/m);
  const descMatch = fm.match(/^description:\s*(.+?)\s*$/m);
  const stripQuotes = (s) => (s ? s.trim().replace(/^['"]|['"]$/g, '') : '');
  return {
    name: stripQuotes(nameMatch?.[1] || ''),
    description: stripQuotes(descMatch?.[1] || ''),
    body,
  };
}

export function expandSkillPlaceholders(body, { skillsRoot, skillDir }) {
  return String(body || '')
    .replaceAll('{{PLUGIN_SKILLS_DIR}}', skillsRoot)
    .replaceAll('{{SKILL_DIR}}', skillDir);
}

export function registerBundledSkills(ctx, { packageRoot, enabled = true } = {}) {
  if (!enabled || !ctx?.skills || typeof ctx.skills.registerProvider !== 'function') {
    return () => {};
  }
  const skillsRoot = path.join(packageRoot, 'skills');

  return ctx.skills.registerProvider((control) => ({
    name: 'dsh-gemini-workflow',
    async list(options = {}) {
      const rank = await getBundledSkillRank();
      const signal = options?.signal || control?.signal;
      const candidates = [];
      let allOk = true;

      for (const skillName of BUNDLED_SKILL_NAMES) {
        if (signal?.aborted) break;
        const skillDir = path.join(skillsRoot, skillName);
        const locator = path.join(skillDir, 'SKILL.md');
        try {
          const raw = await fs.readFile(locator, { encoding: 'utf8', signal });
          const parsed = parseSkillFrontmatter(raw);
          candidates.push({
            name: parsed.name || skillName,
            description: parsed.description || skillName,
            invocation: { modelInvocable: true, userInvocable: true },
            provider: 'dsh-gemini-workflow',
            source: 'bundled',
            rank,
            resourceBase: { kind: 'directory', path: skillDir.split(path.sep).join('/') },
            locator,
          });
        } catch {
          allOk = false;
        }
      }
      return { candidates, complete: allOk };
    },

    async get(candidate, options = {}) {
      const skillName = candidate?.name;
      if (!skillName || !BUNDLED_SKILL_NAMES.includes(skillName)) return undefined;
      const signal = options?.signal || control?.signal;
      const skillDir = path.join(skillsRoot, skillName);
      const locator = path.join(skillDir, 'SKILL.md');
      try {
        const raw = await fs.readFile(locator, { encoding: 'utf8', signal });
        const parsed = parseSkillFrontmatter(raw);
        const { rank: _rank, locator: _locator, ...summary } = candidate;
        return {
          ...summary,
          name: parsed.name || skillName,
          description: parsed.description || candidate.description,
          content: expandSkillPlaceholders(parsed.body, { skillsRoot, skillDir }),
        };
      } catch (err) {
        if (err?.code === 'ENOENT') {
          control?.invalidate?.();
          return undefined;
        }
        throw err;
      }
    },
  }));
}
