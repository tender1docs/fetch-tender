import { describe, expect, it } from 'vitest';
import { parseIndianDate, parseMoney } from '../src/normalise';

describe('parseIndianDate', () => {
  it('reads Indian time as UTC', () => {
    expect(parseIndianDate('27/11/2026 06:00 PM')?.toISOString()).toBe('2026-11-27T12:30:00.000Z');
    expect(parseIndianDate('01/12/2026 12:05 AM')?.toISOString()).toBe('2026-11-30T18:35:00.000Z');
    expect(parseIndianDate('01/12/2026 12:00 PM')?.toISOString()).toBe('2026-12-01T06:30:00.000Z');
  });
  it('rejects missing or impossible dates', () => {
    for (const bad of ['', null, 'soon', '31/02/2026 10:00 AM']) expect(parseIndianDate(bad)).toBeNull();
  });
});

describe('parseMoney', () => {
  it('reads every portal format', () => {
    expect(parseMoney('₹ 2,95,07,88,956')).toBe(2950788956);
    expect(parseMoney('118170000000.00')).toBe(118170000000);
    expect(parseMoney('Rs.59015779.00')).toBe(59015779);
    expect(parseMoney('29500 (INR)')).toBe(29500);
  });
  it('returns null for text instead of guessing', () => {
    for (const bad of ['', 'As per tender', '2% of value', 'Rs.100 per lakh']) expect(parseMoney(bad)).toBeNull();
  });
});
