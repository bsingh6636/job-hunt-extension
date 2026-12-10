import { describe, expect, it } from 'vitest';
import { cleanLink } from '../src/shared/utils/url';

describe('cleanLink', () => {
  it('drops the hash and tracking params, keeps the rest', () => {
    expect(cleanLink('https://docs.google.com/forms/d/e/1FAIpQLSc-abc/viewform?usp=sf_link#x')).toBe('https://docs.google.com/forms/d/e/1FAIpQLSc-abc/viewform');
    expect(cleanLink('https://acme.com/careers/42?utm_source=li&gclid=1&ref=me')).toBe('https://acme.com/careers/42?ref=me');
  });

  it('Glassdoor keeps only jl, Indeed only jk', () => {
    expect(
      cleanLink('https://www.glassdoor.co.in/job-listing/mern-mean-developer-stellaspire-JV_IC2851180_KO0,19_KE20,31.htm?jl=1010331632015&tgt=GD_JOB_VIEW&src=GD_JOB_AD&pos=108&srs=EMAIL_JOB_ALERT'),
    ).toBe('https://www.glassdoor.co.in/job-listing/mern-mean-developer-stellaspire-JV_IC2851180_KO0,19_KE20,31.htm?jl=1010331632015');
    expect(cleanLink('https://in.indeed.com/viewjob?jk=abc123&from=serp&vjs=3')).toBe('https://in.indeed.com/viewjob?jk=abc123');
  });

  it('adds https when the scheme is missing, rejects non-links', () => {
    expect(cleanLink('forms.gle/abc123')).toBe('https://forms.gle/abc123');
    expect(cleanLink('  ')).toBeNull();
    expect(cleanLink('referral for SDE-2')).toBeNull();
    expect(cleanLink('javascript:alert(1)')).toBeNull();
    expect(cleanLink('mailto:a@b.com')).toBeNull();
  });

  it('LinkedIn: no query, and job links become /jobs/view/<id>/', () => {
    expect(cleanLink('https://www.linkedin.com/feed/update/urn:li:activity:7529777128129691648/?utm_source=share')).toBe(
      'https://www.linkedin.com/feed/update/urn:li:activity:7529777128129691648/',
    );
    expect(cleanLink('https://www.linkedin.com/jobs/view/4123456789/?refId=x&trackingId=y')).toBe('https://www.linkedin.com/jobs/view/4123456789/');
    expect(cleanLink('https://in.linkedin.com/jobs/view/node-developer-at-acme-4123456789')).toBe('https://www.linkedin.com/jobs/view/4123456789/');
    expect(cleanLink('https://www.linkedin.com/jobs/search/?currentJobId=4123456789&keywords=node')).toBe('https://www.linkedin.com/jobs/view/4123456789/');
  });
});
