import { describe, expect, it } from 'vitest';
import { connectDb } from '../src/models';
import { assertTestDatabase } from '../../../scripts/test-guard';

describe('the test database guard', () => {
  it('allows only local databases named for tests', () => {
    expect(() => assertTestDatabase('mongodb://127.0.0.1:27017/tender_test_api')).not.toThrow();
    expect(() => assertTestDatabase('mongodb://localhost/tender-test')).not.toThrow();
    expect(() => assertTestDatabase('mongodb://127.0.0.1:27017/tender')).toThrow('test');
    expect(() => assertTestDatabase('mongodb+srv://u:p@cluster.example.net/tender_test')).toThrow('this computer');
    expect(() => assertTestDatabase('mongodb://10.0.0.5:27017/tender_test')).toThrow('this computer');
    expect(() => assertTestDatabase('mongodb://127.0.0.1,db.example.net/tender_test')).toThrow('this computer');
  });

  it('stops a test from connecting to a real database before anything is sent', async () => {
    await expect(connectDb('mongodb+srv://u:p@cluster.example.net/tender')).rejects.toThrow('this computer');
  });
});
