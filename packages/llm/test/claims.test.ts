import { describe, expect, it } from 'vitest';
import { claimChecks, missingFromQuote } from '../src/verify';

describe('wording must stay inside its quote', () => {
  it('accepts the same number written another way', () => {
    expect(missingFromQuote('minimum of 3 similar works', 'They should have completed minimum of 03 (three) similar work')).toEqual([]);
    expect(missingFromQuote('for 2 years from retirement', 'disqualified for a period of two years from the date of retirement')).toEqual([]);
    expect(missingFromQuote('Rs. 1 lakh', 'Rs. 01.00 lakh (Rupees One Lakh only)')).toEqual([]);
    expect(missingFromQuote('Rs. 1,50,000', 'amount Rs.150000/-')).toEqual([]);
    expect(missingFromQuote('Rs. 200000', 'EMD Rs. 200000.00')).toEqual([]);
  });
  it('accepts short years against long ones', () => {
    expect(missingFromQuote('(2023-24, 2024-25, 2025-26)', '1 2023-2024 2 2024-2025 3 2025-2026')).toEqual([]);
  });
  it('catches a number the quote does not have', () => {
    expect(missingFromQuote('turnover not less than Rs. 25 lakhs', 'Annual Turnover of Rs.1crore')).toEqual(['25']);
    expect(missingFromQuote('Rs. 100 affidavit', 'Certified that the firm has not been blacklisted')).toEqual(['100']);
  });
  it('catches an email address the quote does not have, and ignores digits inside it', () => {
    expect(missingFromQuote('9014388802, dulamraghu30@gmail.com', 'Contact Details: 9014388802')).toEqual(['dulamraghu30@gmail.com']);
    expect(missingFromQuote('9014388802', 'Contact Details: 9014388802')).toEqual([]);
  });
});

describe('claimChecks', () => {
  const result = {
    checks: { 'eligibility.0': 'verified', 'eligibility.1': 'verified', 'eligibility.2': 'not-found', bidSecurity: 'verified' },
    eligibility: [
      { requirement: 'Turnover Rs. 25 lakhs', quote: 'Turnover of Rs.1crore' },
      { requirement: 'Turnover Rs. 1 crore', quote: 'Turnover of Rs.1crore' },
      { requirement: 'Needs 9 licences', quote: 'invented' },
    ],
    bidSecurity: { value: 'Rs. 200000', file: 'website', quote: 'Bid Security Rs. 200000.00' },
  };
  it('downgrades only found quotes whose wording goes beyond them', () => {
    expect(claimChecks(result)).toEqual({ 'eligibility.0': 'beyond-quote', 'eligibility.1': 'verified', 'eligibility.2': 'not-found', bidSecurity: 'verified' });
  });
  it('does not change the saved reading', () => {
    claimChecks(result);
    expect(result.checks['eligibility.0']).toBe('verified');
  });
});

describe('documents to submit', () => {
  const source = [{ name: 'nit.pdf', text: 'Bidders must upload a copy of PAN card and GST certificate.' }];
  const result: any = {
    eligibility: [], contractTerms: [],
    requiredDocuments: [
      { item: 'PAN card copy', file: 'nit.pdf', quote: 'a copy of PAN card' },
      { item: 'Net worth certificate', file: 'nit.pdf', quote: 'net worth certificate' },
      { item: 'Affidavit of 2023-24', file: 'nit.pdf', quote: 'GST certificate' },
    ],
  };
  it('checks each item against the file, and flags added numbers', async () => {
    const { verifyQuotes, claimChecks } = await import('../src/verify');
    const checks = verifyQuotes(result, source, []);
    expect(checks['requiredDocuments.0']).toBe('verified');
    expect(checks['requiredDocuments.1']).toBe('not-found');
    expect(claimChecks({ ...result, checks })['requiredDocuments.2']).toBe('beyond-quote');
  });
});
