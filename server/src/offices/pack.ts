// 办公管理包定义（cosyee:offices）：子 skill 快照、托管依赖、运行环境与命令补装映射。
import path from 'node:path';
import { libreofficeDep, tesseractDep } from '../pack/deps/heavy.js';
import { nodeDep, pythonDep, uvDep } from '../pack/deps/runtime.js';
import { pandocDep, popplerDep, qpdfDep } from '../pack/deps/tools.js';
import type { PackDef } from '../pack/manager.js';

/** 删掉指定 Markdown 标题那一节（从该标题起到下一个同级或更高级标题，或到文末） */
export function stripMarkdownSection(text: string, heading: string): string {
  const normalized = text.replace(/\r\n/g, '\n');
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const startRe = new RegExp(`^(#{1,6})\\s+${escaped}\\s*$`, 'm');
  const m = startRe.exec(normalized);
  if (!m) return text;
  const level = m[1]!.length;
  const afterTitle = m.index + m[0].length;
  const rest = normalized.slice(afterTitle);
  const nextRe = new RegExp(`^#{1,${level}}\\s+`, 'm');
  const next = nextRe.exec(rest);
  const before = normalized.slice(0, m.index).replace(/\n+$/, '');
  if (!next) return before ? `${before}\n` : '';
  const tail = rest.slice(next.index);
  return before ? `${before}\n\n${tail}` : tail;
}

export function transformMarkitdown(relPath: string, text: string): string {
  if (relPath !== 'SKILL.md') return text;
  return stripMarkdownSection(text, 'Citing Scientific Agent Skills');
}

export const officesPack: PackDef = {
  id: 'offices',
  name: '办公',
  skills: [
    {
      id: 'docx',
      name: 'Word',
      repo: 'anthropics/skills',
      ref: 'main',
      dir: 'skills/docx',
      pip: ['defusedxml', 'lxml'],
      npm: ['docx'],
      deps: ['pandoc', 'libreoffice', 'poppler'],
    },
    {
      id: 'pdf',
      name: 'PDF',
      repo: 'anthropics/skills',
      ref: 'main',
      dir: 'skills/pdf',
      pip: ['pypdf', 'pdfplumber', 'reportlab', 'pandas', 'openpyxl', 'pytesseract', 'pdf2image', 'Pillow'],
      deps: ['poppler', 'qpdf', 'tesseract'],
    },
    {
      id: 'pptx',
      name: 'PowerPoint',
      repo: 'anthropics/skills',
      ref: 'main',
      dir: 'skills/pptx',
      pip: ['python-pptx', 'Pillow', 'defusedxml', 'lxml'],
      npm: ['pptxgenjs'],
      deps: ['libreoffice', 'poppler'],
    },
    {
      id: 'xlsx',
      name: 'Excel',
      repo: 'anthropics/skills',
      ref: 'main',
      dir: 'skills/xlsx',
      pip: ['openpyxl', 'pandas', 'markitdown', 'defusedxml'],
      deps: ['libreoffice'],
    },
    {
      id: 'markitdown',
      name: 'MarkItDown',
      repo: 'K-Dense-AI/scientific-agent-skills',
      ref: 'main',
      dir: 'skills/markitdown',
      pip: ['markitdown[all]'],
      rev: 1,
      transform: transformMarkitdown,
    },
    {
      id: 'mineru',
      name: 'MinerU',
      repo: 'opendatalab/MinerU',
      ref: 'master',
      dir: 'skills/mineru',
      pip: ['mineru>=4.0,<5'],
    },
  ],
  deps: [uvDep, pythonDep, nodeDep, popplerDep, pandocDep, qpdfDep, tesseractDep, libreofficeDep],
  baseDeps: ['uv', 'python'],
  commands: {
    markitdown: { pip: ['markitdown[all]'] },
    mineru: { pip: ['mineru>=4.0,<5'] },
    'mineru-kit': { pip: ['mineru>=4.0,<5'] },
    soffice: { deps: ['libreoffice'] },
    pdftoppm: { deps: ['poppler'] },
    pdftotext: { deps: ['poppler'] },
    pdfinfo: { deps: ['poppler'] },
    pdfimages: { deps: ['poppler'] },
    pandoc: { deps: ['pandoc'] },
    qpdf: { deps: ['qpdf'] },
    tesseract: { deps: ['tesseract'] },
  },
  env: (root) => ({
    MINERU_MODEL_SOURCE: 'modelscope',
    MINERU_TELEMETRY_DISABLED: '1',
    MINERU_HOME: path.join(root, 'mineru'),
  }),
};
