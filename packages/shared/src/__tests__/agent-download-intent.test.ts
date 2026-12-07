import { describe, expect, it } from 'vitest';
import {
  extractAgentDownloadPaths,
  extractAgentMarkdownImagePaths,
  isAgentImagePath,
  normalizeAgentDownloadPath,
  parseAgentDownloadDirective,
  resolveAgentImageSource,
} from '../agent-download-intent.js';

describe('agent download intent', () => {
  it('accepts portable relative paths and rejects path escapes', () => {
    expect(normalizeAgentDownloadPath('output/final report.pdf')).toBe('output/final report.pdf');
    expect(normalizeAgentDownloadPath('../secret.txt')).toBeNull();
    expect(normalizeAgentDownloadPath('/tmp/secret.txt')).toBeNull();
    expect(normalizeAgentDownloadPath('C:\\secret.txt')).toBeNull();
    expect(normalizeAgentDownloadPath('output\\report.pdf')).toBeNull();
  });

  it('only extracts complete directives outside fenced code blocks', () => {
    const content = [
      'Download:',
      '::agent-download{file="output/report.pdf"}',
      '```text',
      '::agent-download{file="output/example.pdf"}',
      '```',
      '::agent-download{file="output/report.pdf"}',
    ].join('\n');

    expect(parseAgentDownloadDirective('::agent-download{file="output/report.pdf"}'))
      .toBe('output/report.pdf');
    expect(extractAgentDownloadPaths(content)).toEqual(['output/report.pdf']);
  });

  it('recognizes image files by extension, case-insensitively', () => {
    expect(isAgentImagePath('output/shot.PNG')).toBe(true);
    expect(isAgentImagePath('chart.svg')).toBe(true);
    expect(isAgentImagePath('output/report.pdf')).toBe(false);
    expect(isAgentImagePath('output/.png')).toBe(false);
    expect(isAgentImagePath('images.png/readme')).toBe(false);
  });

  it('maps markdown image sources to safe paths in the working directory', () => {
    const workingDir = '/home/user/project';

    expect(resolveAgentImageSource('output/shot.png')).toBe('output/shot.png');
    expect(resolveAgentImageSource('./output/shot.png')).toBe('output/shot.png');
    expect(resolveAgentImageSource('output/my%20shot.png?raw=1#top')).toBe('output/my shot.png');
    expect(resolveAgentImageSource('/home/user/project/output/截图.png', workingDir)).toBe('output/截图.png');
    expect(resolveAgentImageSource('/home/user/project/output/%E6%88%AA%E5%9B%BE.png', workingDir)).toBe('output/截图.png');
    expect(resolveAgentImageSource('C:\\work\\app\\shot.png', 'C:\\Work\\App')).toBe('shot.png');
    expect(resolveAgentImageSource('/C:/work/app/shot.png', 'C:\\work\\app')).toBe('shot.png');

    expect(resolveAgentImageSource('/home/user/other/shot.png', workingDir)).toBeNull();
    expect(resolveAgentImageSource('/home/user/project/output/shot.png')).toBeNull();
    expect(resolveAgentImageSource('../shot.png')).toBeNull();
    expect(resolveAgentImageSource('output/../../shot.png')).toBeNull();
    expect(resolveAgentImageSource('https://example.com/shot.png')).toBeNull();
    expect(resolveAgentImageSource('data:image/png;base64,AAAA')).toBeNull();
    expect(resolveAgentImageSource('//example.com/shot.png')).toBeNull();
    expect(resolveAgentImageSource('output/report.pdf')).toBeNull();
    expect(resolveAgentImageSource('output/%E0%A4%A.png')).toBeNull();
  });

  it('extracts workspace images shown with markdown, outside code', () => {
    const content = [
      'Before: ![before](output/before.png) and after: ![after](<output/after shot.png> "After")',
      '`![ignored](output/inline-code.png)` and ![remote](https://example.com/a.png)',
      '![absolute](/repo/output/absolute.png) ![outside](/elsewhere/x.png)',
      '```md',
      '![fenced](output/fenced.png)',
      '```',
      '![before](./output/before.png)',
    ].join('\n');

    expect(extractAgentMarkdownImagePaths(content, '/repo')).toEqual([
      'output/before.png',
      'output/after shot.png',
      'output/absolute.png',
    ]);
  });
});
