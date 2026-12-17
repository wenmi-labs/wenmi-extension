const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function main() {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const page = await browser.newPage();
    const html = fs.readFileSync(process.argv[2], 'utf8');
    await page.route('**/*', route => route.abort());
    await page.setContent(html.replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<link\b[^>]*>/gi, ''), { waitUntil: 'domcontentloaded' });
    const source = fs.readFileSync(__dirname + '/popup.js', 'utf8').replace(/start\(\);\s*$/, '');
    const calls = [];
    let url = 'https://eg.indeed.com/jobs?vjk=226e6bc0208fd512';
    const context = vm.createContext({
      document: { getElementById: () => ({}) }, URL, console,
      chrome: {
        tabs: { query: async () => [{ id: 1, url }] },
        scripting: { executeScript: async ({ func }) => {
          const result = await page.evaluate(`(() => { const location = new URL(${JSON.stringify(url)}); const window = { location, _initialData: globalThis.__testInitialData }; return (${func.toString()})(); })()`);
          calls.push(result);
          return [{ result }];
        } },
      },
    });
    vm.runInContext(source, context);
    await vm.runInContext('extractFromPage()', context);
    const draft = vm.runInContext('draft', context);
    assert.equal(draft.companyName, 'Capgemini');
    assert.equal(draft.positionTitle, 'Software Engineer');
    assert.equal(draft.location, 'Cairo');
    console.log('Saved Indeed HTML: PASS');
    assert.ok(draft.jobDescription.includes('\n'), 'description keeps paragraph breaks');
    assert.ok(draft.jobDescription.includes('• '), 'description keeps list bullets');
    assert.ok(!draft.jobDescription.includes('Browse jobs'), 'description excludes footer');

    // Both jobs have the same title, but initial state and JSON-LD still refer
    // to the first employer after a client-side navigation.
    await page.evaluate(() => {
      globalThis.__testInitialData = { autoOpenTwoPaneViewjobResponse: { body: { jobInfoWrapperModel: { jobInfoModel: {
        jobInfoHeaderModel: { jobTitle: 'Software Engineer', companyName: 'Orange Business', formattedLocation: 'Heliopolis' },
        sanitizedJobDescription: '<p>STALE Orange description ' + 'old content '.repeat(200) + '</p>',
      } } } } };
      const script = document.createElement('script');
      script.type = 'application/ld+json';
      script.textContent = JSON.stringify({ '@type': 'JobPosting', title: 'Software Engineer', hiringOrganization: { name: 'Orange Business' }, jobLocation: { address: { addressLocality: 'Heliopolis' } }, description: 'STALE Orange description '.repeat(200) });
      document.head.append(script);
    });
    await vm.runInContext('extractFromPage()', context);
    assert.equal(vm.runInContext('draft.location', context), 'Cairo');
    assert.ok(!vm.runInContext('draft.jobDescription', context).includes('STALE'));
    console.log('Same-title employer switch with stale initial state and JSON-LD: PASS');

    for (const [key, company, title, city] of [
      ['d1b89dc69fb8c0ca', 'Axis', 'Backend Software Engineer', 'Cairo'],
      ['95dc519bcf800e95', 'Smart Eye AB', 'Software Engineer', 'New Cairo'],
      ['8bbf41c9565f2308', 'Property Finder', 'Fullstack Software Engineer', 'Cairo'],
      ['226e6bc0208fd512', 'Capgemini', 'Software Engineer', 'Cairo'],
    ]) {
      url = 'https://eg.indeed.com/jobs?vjk=' + key;
      await page.evaluate(({ key, company, title, city }) => {
        document.querySelectorAll('a[aria-pressed="true"]').forEach(n => n.removeAttribute('aria-pressed'));
        document.getElementById('jobTitle-' + key).closest('a').setAttribute('aria-pressed', 'true');
        const h = document.querySelector('h1');
        if (h) h.textContent = title;
        const desc = document.querySelector('#jobDescriptionText, .simple-job-description-html');
        if (desc) desc.innerHTML = '<p>Industry</p><p>Electronics &amp; Components</p><p>Location: ' + city + '</p>';
      }, { key, company, title, city });
      await vm.runInContext('extractFromPage()', context);
      const next = vm.runInContext('draft', context);
      assert.equal(next.companyName, company, 'switch to ' + company);
      assert.equal(next.positionTitle, title);
      assert.equal(next.location, city);
      assert.ok(!next.jobDescription.includes('STALE'), 'reject previous job description');
      console.log('Switch without reload: ' + company + ' PASS');
    }

    // Modern LinkedIn markup, plus an unrelated extension heading and insights.
    for (const [id, company, title, city] of [
      ['101', 'Stebby', 'Back-End Developer', 'Tallinn, Harjumaa, Estonia'],
      ['102', 'Teamcubate', 'Backend Engineer', 'Serbia'],
      ['103', 'Another Employer', 'Backend Engineer', 'London, United Kingdom'],
      ['101', 'Stebby', 'Back-End Developer', 'Tallinn, Harjumaa, Estonia'],
    ]) {
      url = 'https://www.linkedin.com/jobs/search-results/?currentJobId=' + id;
      await page.setContent(`<h1>Jobs based on your preferences</h1><div><a href="/company/test">${company}</a></div><div><a href="/jobs/view/${id}">${title}</a></div><p>${city} · 1 day ago · 78 people clicked apply</p><h2>Add this job to view your Match Score and tailor your resume.</h2><h2>About the job</h2><p>Build reliable backend systems with our engineering team.</p><ul><li>Design APIs</li><li>Write tests</li></ul><h2>See how you compare</h2><p>Applicant insights must not be captured.</p>`);
      await page.evaluate(title => {
        const descTitle = document.createElement('h3');
        descTitle.textContent = title;
        const mode = document.createElement('p');
        mode.textContent = 'On-site';
        document.querySelector('ul').before(descTitle, mode);
      }, title);
      await vm.runInContext('extractFromPage()', context);
      const next = vm.runInContext('draft', context);
      assert.deepEqual([next.companyName, next.positionTitle, next.location], [company, title, city]);
      assert.ok(!next.jobDescription.includes('Applicant insights'));
      console.log('LinkedIn modern layout switch: ' + company + ' PASS');
    }

    for (const [site, markup, expected] of [
      ['linkedin.com', '<div class="job-details-jobs-unified-top-card__company-name">Teamcubate</div><h1 class="job-details-jobs-unified-top-card__job-title">Backend Engineer — Integrations &amp; Automation</h1><div class="job-details-jobs-unified-top-card__primary-description-container">Serbia · 1 day ago · 78 people clicked apply</div><h2>Add this job to view your Match Score and tailor your resume.</h2><div class="jobs-description__content"><h3>About the job</h3><p>Build backend systems.</p><ul><li>Develop reliable APIs</li><li>Collaborate with engineers</li></ul></div>', ['Teamcubate', 'Backend Engineer — Integrations & Automation', 'Serbia']],
      ['glassdoor.com', '<header data-test="job-details-header"><h1>Backend Engineer</h1><h4>Example Company</h4><div data-test="location">Cairo</div></header><div data-test="jobDescriptionContent"><p>Develop reliable backend services and APIs with our engineering team.</p><ul><li>Design systems</li><li>Write tests</li></ul></div>', ['Example Company', 'Backend Engineer', 'Cairo']],
      ['example.com', '<h1>Software Engineer</h1><div class="company">Example Company</div><div class="location">Cairo</div><article class="description"><p>Build and maintain backend services that support our customers and deliver reliable software with the engineering team.</p><ul><li>Write tests</li></ul></article>', ['Example Company', 'Software Engineer', 'Cairo']],
    ]) {
      url = 'https://' + site + '/jobs/123';
      await page.setContent(markup);
      await vm.runInContext('extractFromPage()', context);
      const next = vm.runInContext('draft', context);
      assert.deepEqual([next.companyName, next.positionTitle, next.location], expected);
      assert.ok(next.jobDescription.includes('\n'), 'formatting on ' + site);
      assert.ok(next.jobDescription.includes('• '), 'list bullets on ' + site);
      console.log(site + ' fixture: PASS');
    }
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
