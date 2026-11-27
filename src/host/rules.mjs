// Global system prompt rules loader (`rules/AGENTS.md`) via DSH `ctx.systemPrompt.section()`.

import fs from 'node:fs';
import path from 'node:path';

export const RULES_SECTION_NAME = 'dsh-gemini-workflow:rules';

export function loadRulesText(packageRoot) {
  const rulesPath = path.join(packageRoot, 'rules', 'AGENTS.md');
  const skillsRoot = path.join(packageRoot, 'skills');
  const raw = fs.readFileSync(rulesPath, 'utf8');
  return raw.replaceAll('{{PLUGIN_SKILLS_DIR}}', skillsRoot);
}

export function registerGlobalRules(ctx, { packageRoot, enabled = true } = {}) {
  if (!enabled || !ctx?.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    return () => {};
  }
  const text = loadRulesText(packageRoot);
  return ctx.systemPrompt.section({
    name: RULES_SECTION_NAME,
    order: 550,
    interpolate: false,
    text,
  });
}
