import path from 'node:path';
import { AntigravityPaths, pathExists, readJsonFile, writeJsonAtomic } from '../paths.js';
import type { PromptTemplate } from '../../shared/types.js';

const DEFAULT_TEMPLATES: PromptTemplate[] = [
  {
    id: 'code-review-audit',
    name: '코드 변경점 및 보안 점검',
    category: 'Review',
    model: 'pro',
    tags: ['review', 'audit'],
    prompt:
      '현재 워크스페이스의 최근 변경사항(git diff / git status)을 점검하고, 잠재적 버그·보안 위험·누락된 테스트를 항목별로 요약해줘.',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'test-triage',
    name: '테스트 실행 및 실패 분석',
    category: 'QA',
    model: 'flash',
    tags: ['tests', 'triage'],
    prompt:
      '프로젝트의 테스트 스위트를 실행하고 실패한 테스트가 있으면 원인과 수정 방안을 정리해줘.',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'daily-workspace-digest',
    name: '워크스페이스 상태 브리핑',
    category: 'Operations',
    model: 'flash_lite',
    tags: ['digest', 'status'],
    prompt:
      '현재 프로젝트 구조, 최근 커밋 이력, TODO/FIXME 항목을 한눈에 볼 수 있게 브리핑해줘.',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

function templatesFile(paths: AntigravityPaths): string {
  return path.join(paths.pluginDataDir, 'templates.json');
}

export async function listTemplates(
  paths: AntigravityPaths,
): Promise<PromptTemplate[]> {
  const filePath = templatesFile(paths);
  if (!(await pathExists(filePath))) {
    await writeJsonAtomic(filePath, DEFAULT_TEMPLATES);
    return DEFAULT_TEMPLATES;
  }
  const data = await readJsonFile<PromptTemplate[]>(filePath, DEFAULT_TEMPLATES);
  return Array.isArray(data) ? data : DEFAULT_TEMPLATES;
}

export async function saveTemplate(
  paths: AntigravityPaths,
  input: {
    id?: string;
    name: string;
    category: string;
    model: 'flash_lite' | 'flash' | 'pro';
    tags: string[];
    prompt: string;
  },
): Promise<PromptTemplate[]> {
  const existing = await listTemplates(paths);
  const now = new Date().toISOString();
  const id =
    input.id?.trim() ||
    `${input.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'tpl'}-${Date.now().toString(36)}`;

  const nextItem: PromptTemplate = {
    id,
    name: input.name.trim(),
    category: input.category.trim() || 'General',
    model: input.model,
    tags: input.tags.map((t) => t.trim()).filter(Boolean),
    prompt: input.prompt,
    createdAt: existing.find((t) => t.id === id)?.createdAt ?? now,
    updatedAt: now,
  };

  const idx = existing.findIndex((t) => t.id === id);
  const updated =
    idx >= 0
      ? existing.map((t, i) => (i === idx ? nextItem : t))
      : [nextItem, ...existing];

  await writeJsonAtomic(templatesFile(paths), updated);
  return updated;
}

export async function deleteTemplate(
  paths: AntigravityPaths,
  id: string,
): Promise<PromptTemplate[]> {
  const existing = await listTemplates(paths);
  const updated = existing.filter((t) => t.id !== id);
  await writeJsonAtomic(templatesFile(paths), updated);
  return updated;
}
