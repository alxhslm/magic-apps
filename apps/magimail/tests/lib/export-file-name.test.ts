import { describe, it, expect } from 'vitest';
import { exportPdfFileName } from '../../src/lib/export-file-name.js';

describe('exportPdfFileName', () => {
  it('keeps a plain subject whole', () => {
    expect(exportPdfFileName('Quarterly Report')).toBe('Quarterly Report');
  });

  it('replaces the characters macOS disallows in a filename', () => {
    expect(exportPdfFileName('Re: Q3 / Design [FINAL]?')).toBe('Re- Q3 - Design [FINAL]-');
  });

  it('collapses runs of whitespace into single spaces', () => {
    expect(exportPdfFileName('Two   Words')).toBe('Two Words');
  });

  it('trims surrounding whitespace', () => {
    expect(exportPdfFileName('  padded  ')).toBe('padded');
  });

  it('truncates a runaway subject to a hundred characters', () => {
    const long = 'x'.repeat(200);
    expect(exportPdfFileName(long)).toHaveLength(100);
  });

  it('falls back to "Email" when nothing survives the sanitising', () => {
    expect(exportPdfFileName('   ')).toBe('Email');
  });
});
