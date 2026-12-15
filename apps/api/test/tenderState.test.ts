import { describe, expect, it } from 'vitest';
import { tenderState } from '../src/tenderState';

const day = 86_400_000;
const later = new Date(Date.now() + 5 * day);

describe('tender status in the list', () => {
  it('is open by default, closed after the deadline and removed when it left the list', () => {
    expect(tenderState({ closingAt: later }, [])).toBe('open');
    expect(tenderState({ closingAt: new Date(Date.now() - day) }, [])).toBe('closed');
    expect(tenderState({ closingAt: later, missingSince: new Date() }, [])).toBe('removed');
  });
  it('is postponed when the closing date moved later, not earlier', () => {
    const moved = (from: number, to: number) => [{ field: 'closingAt', from: new Date(from), to: new Date(to) }];
    expect(tenderState({ closingAt: later }, moved(Date.now(), Date.now() + day))).toBe('postponed');
    expect(tenderState({ closingAt: later }, moved(Date.now() + day, Date.now()))).toBe('open');
  });
  it('shows a corrigendum for a new or replaced file, or a file named like one', () => {
    expect(tenderState({ closingAt: later }, [{ field: 'document: new.pdf', from: null, to: 'h' }])).toBe('corrigendum');
    expect(tenderState({ closingAt: later }, [{ field: 'document: old.pdf', from: 'h', to: null }])).toBe('open');
    expect(tenderState({ closingAt: later }, [], ['Corrigendum-1.pdf'])).toBe('corrigendum');
  });
});
