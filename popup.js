const APP_URL = 'https://wenmi.app';
const EXTENSION_VERSION = '0.6.0';
const API_URL = 'https://api.wenmi.app';
const app = document.getElementById('app');
let token = null;
let draft = { companyName: '', positionTitle: '', location: '', jobUrl: '', jobDescription: '' };
let captureMethod = 'generic';
let sourceSite = '';
let capturedPageUrl = '';
let capturedJobIdentity = '';
let watchTimer = null;
let refreshInProgress = false;

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const setView = html => { app.innerHTML = `<div class="brand"><h1><img class="brand-wordmark" src="branding/wenmi-logo-primary.svg" alt="wenmi" width="112" height="29" /><span class="brand-caption">Job Capture</span></h1><span class="version">v${EXTENSION_VERSION}</span></div>${html}`; };
const errorView = message => setView(`<div class="error">${escapeHtml(message)}</div><button id="retry">Try again</button>`);

async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${API_URL}${path}`, { ...options, credentials: 'omit', headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || 'Request failed');
  return data;
}

async function connect() {
  const state = crypto.randomUUID();
  const verifier = [...crypto.getRandomValues(new Uint8Array(32))].map(x => x.toString(16).padStart(2, '0')).join('');
  const challengeBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(challengeBytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const redirectUri = chrome.identity.getRedirectURL('lattice');
  const url = `${APP_URL}/extension/connect?redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}&code_challenge=${encodeURIComponent(challenge)}`;
  const callback = await chrome.identity.launchWebAuthFlow({ url, interactive: true });
  const callbackUrl = new URL(callback);
  if (callbackUrl.searchParams.get('state') !== state) throw new Error('Invalid authorization state');
  const result = await fetch(`${API_URL}/auth/extension/token`, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: callbackUrl.searchParams.get('code'), codeVerifier: verifier }) }).then(async response => { const data = await response.json(); if (!response.ok) throw new Error(data.message || 'Could not connect'); return data; });
  token = result.accessToken;
  await chrome.storage.local.set({ latticeRefreshToken: result.refreshToken });
}

async function loadToken() {
  const stored = await chrome.storage.local.get('latticeRefreshToken');
  if (!stored.latticeRefreshToken) return false;
  try {
    const result = await fetch(`${API_URL}/auth/extension/refresh`, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: stored.latticeRefreshToken }) }).then(async response => { const data = await response.json(); if (!response.ok) throw new Error(data.message || 'Session expired'); return data; });
    token = result.accessToken;
    await chrome.storage.local.set({ latticeRefreshToken: result.refreshToken });
    return true;
  } catch { await chrome.storage.local.remove('latticeRefreshToken'); return false; }
}

async function extractFromPage() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('No active page was found.');
  // Read the visible top-level job page only. Embedded Indeed frames can
  // expose partial card text and otherwise win the result scoring step.
  const result = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: () => {
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim();

    // LinkedIn periodically changes its component tree and can render the
    // detail panel inside shadow roots. Search every accessible root instead
    // of relying on one brittle class name.
    const roots = [document];
    const visitShadowRoots = root => {
      if (!root?.querySelectorAll) return;
      for (const node of root.querySelectorAll('*')) {
        if (node.shadowRoot && !roots.includes(node.shadowRoot)) {
          roots.push(node.shadowRoot);
          visitShadowRoots(node.shadowRoot);
        }
      }
    };
    visitShadowRoots(document);
    const queryAll = selector => roots.flatMap(root => [...(root.querySelectorAll?.(selector) || [])]);
    const meta = name => document.querySelector(`meta[property="${name}"], meta[name="${name}"]`)?.getAttribute('content') || '';
    const firstText = selectors => selectors.flatMap(selector => queryAll(selector).map(node => node.textContent || '')).map(clean).find(Boolean) || '';
    const firstMarkup = selectors => selectors.flatMap(selector => queryAll(selector).map(node => node.innerHTML || node.innerText || node.textContent || '')).find(value => clean(value)) || '';
    const normalizeDescription = value => {
      const container = document.createElement('div');
      container.innerHTML = String(value || '')
        // Indeed commonly nests paragraphs inside list items. Handle that
        // pattern before generic block tags so the bullet stays with its text.
        .replace(/<li[^>]*>\s*(?:<p[^>]*>)?/gi, '\n• ')
        .replace(/<\/p>\s*<\/li>/gi, '\n')
        .replace(/<\/li>/gi, '\n')
        .replace(/<\/?(?:p|div|section|article|h[1-6]|ul|ol|br)[^>]*>/gi, '\n')
        .replace(/\\n/g, '\n');
      container.querySelectorAll('style, script, noscript, svg').forEach(node => node.remove());
      return (container.innerText || container.textContent || '')
        .replace(/\r/g, '')
        .split(/\n+/)
        .map(line => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    };
    const visibleLines = roots.flatMap(root => (root.body?.innerText || root.textContent || '').split(/\n+/)).map(clean).filter(line => line.length > 1);
    // Never treat an anti-bot challenge as a job. In particular, Glassdoor
    // may return a Cloudflare page whose heading and Ray ID otherwise look
    // like ordinary title/company fields to a generic reader.
    const challengeText = `${document.title}\n${visibleLines.slice(0, 40).join('\n')}`;
    if (/\b(?:humans only|just a moment|verify (?:you are )?human|ray id|checking your browser)\b/i.test(challengeText)) {
      return { blocked: true, url: window.location.href };
    }
    const firstMatchingLine = pattern => visibleLines.find(line => pattern.test(line)) || '';
    const host = location.hostname.toLowerCase();
    const linkedinJobId = host.includes('linkedin.com')
      ? new URL(window.location.href).searchParams.get('currentJobId') || window.location.pathname.match(/\/jobs\/view\/(\d+)/)?.[1]
      : '';
    const linkedinTitle = linkedinJobId ? queryAll(`a[href*="/jobs/view/${linkedinJobId}"]`)
      .map(node => clean(node.textContent)).find(value => value && value.length < 180) || '' : '';
    const indeedJobKey = host.includes('indeed.com') ? new URL(window.location.href).searchParams.get('vjk') : null;
    const indeedCandidates = host.includes('indeed.com')
      ? queryAll('[data-jk], a[aria-pressed="true"][href*="/viewjob"], [aria-pressed="true"][id^="job_"]')
      : [];
    const indeedSelected = (indeedJobKey
      ? indeedCandidates.find(node => node.getAttribute?.('data-jk') === indeedJobKey)
      : null)
      || indeedCandidates.find(node => node.getAttribute?.('aria-pressed') === 'true');
    const indeedCard = indeedSelected?.closest?.('li') || indeedSelected?.parentElement?.parentElement;
    const indeedTitle = clean(indeedSelected?.querySelector?.('[id^="jobTitle-"]')?.textContent || indeedSelected?.getAttribute?.('aria-label')?.replace(/^full details of\s*/i, ''));
    const indeedCompany = clean(indeedCard?.querySelector?.('[data-testid="company-name"]')?.textContent);
    const indeedLocation = clean(indeedCard?.querySelector?.('[data-testid="text-location"]')?.textContent);
    let indeedSelectedCompany = '';
    let indeedSelectedLocation = '';
    for (let scope = indeedSelected, depth = 0; scope && depth < 12; scope = scope.parentElement, depth += 1) {
      const companyNode = scope.querySelector?.('[data-testid="company-name"]');
      const locationNode = scope.querySelector?.('[data-testid="text-location"]');
      if (!indeedSelectedCompany) indeedSelectedCompany = clean(companyNode?.textContent);
      if (!indeedSelectedLocation) indeedSelectedLocation = clean(locationNode?.textContent);
      if (indeedSelectedCompany || indeedSelectedLocation) break;
    }
    const roleTitlePattern = /developer|engineer|designer|manager|analyst|specialist|intern|architect|consultant|scientist|director|lead|officer/i;
    const indeedCardLines = (indeedCard?.innerText || '').split(/\n+/).map(clean).filter(Boolean);
    const indeedCardCompany = indeedCardLines.find(line => line
      && line.toLowerCase() !== indeedTitle.toLowerCase()
      && !roleTitlePattern.test(line)
      && !/^(remote|hybrid|on-site|permanent|full-time|part-time|easy apply|save|share|cairo|new cairo|egypt)$/i.test(line)
      && !/\b(?:applicants?|ago|salary|hourly)\b/i.test(line));
    const indeedTitleNodes = queryAll('h1, [data-testid*="jobTitle"], [data-testid*="job-title"], [class*="JobInfoHeader-title"]');
    const indeedTitleNode = indeedTitleNodes.find(node => clean(node.textContent) === indeedTitle)
      || indeedTitleNodes.find(node => {
        const value = clean(node.textContent);
        return value && value.length < 180 && roleTitlePattern.test(value)
          && !/jobs based|jobs in|sort by|main content|results helpful/i.test(value);
      });
    const indeedDisplayedTitle = clean(indeedTitleNode?.textContent || indeedTitle);
    let indeedHeaderCompany = '';
    const indeedDetailHeading = queryAll('h1').find(node => {
      const value = clean(node.textContent);
      return value && value.toLowerCase() === (indeedDisplayedTitle || indeedTitle).toLowerCase();
    });
    for (let scope = indeedDetailHeading?.parentElement, depth = 0; scope && depth < 8 && !indeedHeaderCompany; scope = scope.parentElement, depth += 1) {
      const lines = (scope.innerText || '').split(/\n+/).map(clean).filter(Boolean);
      const index = lines.findIndex(line => line.toLowerCase() === (indeedDisplayedTitle || indeedTitle).toLowerCase());
      if (index < 0) continue;
      indeedHeaderCompany = lines.slice(index + 1, index + 4).find(line => line
        && line.toLowerCase() !== (indeedDisplayedTitle || indeedTitle).toLowerCase()
        && !roleTitlePattern.test(line)
        && !/^(cairo|new cairo|remote|hybrid|on-site|permanent|full-time|part-time|apply|save|share)$/i.test(line)
        && !/\b(?:applicants?|ago|salary|hourly)\b/i.test(line)) || '';
    }
    let indeedDetailsCompany = '';
    for (let scope = indeedTitleNode?.parentElement, depth = 0; scope && depth < 12; scope = scope.parentElement, depth += 1) {
      const candidates = [...scope.querySelectorAll?.('[data-testid="inlineHeader-companyName"], [data-testid="company-name"], a[href*="/cmp/"], a[data-testid*="company"], a[href*="/company/"], [data-company-name], [class*="companyName"], [class*="company-name"]') || []];
      const value = candidates.map(node => clean(node.textContent)).find(candidate => candidate
        && candidate.toLowerCase() !== indeedDisplayedTitle.toLowerCase()
        && !/^(apply|save|share|report job)$/i.test(candidate));
      if (!value) continue;
      indeedDetailsCompany = value;
      break;
    }
    // Direct detail-panel company: look for a company link adjacent to the
    // detail-panel h1 in the right-side pane, independent of traversal depth.
    let indeedDetailPanelCompany = '';
    if (host.includes('indeed.com') && !indeedDetailsCompany) {
      // Find the detail panel container – it typically wraps the h1 and the
      // company link. Walk all h1 elements matching the title and search
      // outward for company links.
      const h1Nodes = queryAll('h1').filter(node => {
        const value = clean(node.textContent);
        return value && value.toLowerCase() === (indeedDisplayedTitle || indeedTitle).toLowerCase();
      });
      for (const h1 of h1Nodes) {
        for (let scope = h1.parentElement, depth = 0; scope && depth < 15; scope = scope.parentElement, depth += 1) {
          const companyLinks = [...scope.querySelectorAll?.('a[href*="/cmp/"], [data-testid="inlineHeader-companyName"], [data-testid="company-name"], a[data-testid*="company"]') || []];
          const value = companyLinks.map(node => clean(node.textContent)).find(candidate => candidate
            && candidate.toLowerCase() !== (indeedDisplayedTitle || indeedTitle).toLowerCase()
            && !/^(apply|save|share|report job)$/i.test(candidate));
          if (value) { indeedDetailPanelCompany = value; break; }
        }
        if (indeedDetailPanelCompany) break;
      }
    }
    const scriptTexts = host.includes('indeed.com') ? [...document.scripts].map(script => script.textContent || '') : [];
    const stateValue = key => {
      const pattern = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`);
      for (const scriptText of scriptTexts) {
        const match = scriptText.match(pattern);
        if (!match) continue;
        try {
          const value = JSON.parse(`"${match[1]}"`);
          if (value && !/^\s*\(\(\)=>|sourceMappingURL=|webpack|function\s*\(/i.test(value)) return value;
        } catch { /* try the next script */ }
      }
      return '';
    };
    // Initial page state can survive SPA job switches. A title alone is not
    // an identity: different employers commonly advertise the same title.
    const indeedJobModel = window._initialData?.autoOpenTwoPaneViewjobResponse?.body?.jobInfoWrapperModel?.jobInfoModel || {};
    const indeedHeaderModel = indeedJobModel.jobInfoHeaderModel || {};
    const initialStateTitle = clean(indeedHeaderModel.jobTitle);
    const initialStateCompany = clean(indeedHeaderModel.companyName);
    const initialStateLocation = clean(indeedHeaderModel.formattedLocation || indeedHeaderModel.location);
    const initialStateDescription = indeedJobModel.sanitizedJobDescription || '';
    const initialStateMatches = Boolean(
      initialStateTitle
      && initialStateCompany.toLowerCase() === (indeedSelectedCompany || indeedCompany || indeedDetailsCompany || indeedHeaderCompany).toLowerCase()
      && ((indeedTitle && initialStateTitle.toLowerCase() === indeedTitle.toLowerCase())
        || (indeedDisplayedTitle && initialStateTitle.toLowerCase() === indeedDisplayedTitle.toLowerCase()))
    );
    const indeedStateTitle = initialStateMatches ? initialStateTitle : stateValue('jobTitle');
    const indeedStateCompany = initialStateMatches ? initialStateCompany : stateValue('companyName');
    const indeedStateDescription = (initialStateMatches ? initialStateDescription : stateValue('sanitizedJobDescription')).replace(/\\u003C|\\u003E/g, ' ');
    const sameIndeedState = Boolean(
      indeedStateTitle && indeedStateCompany
      && indeedStateCompany.toLowerCase() === (indeedSelectedCompany || indeedCompany || indeedDetailsCompany || indeedHeaderCompany).toLowerCase()
      && ((indeedTitle && indeedStateTitle.toLowerCase() === indeedTitle.toLowerCase())
        || (indeedDisplayedTitle && indeedStateTitle.toLowerCase() === indeedDisplayedTitle.toLowerCase()))
      && !indeedStateCompany.toLowerCase().includes((indeedTitle || indeedDisplayedTitle || '').toLowerCase())
    );
    const jsonLd = [...document.querySelectorAll('script[type="application/ld+json"]')].map(node => { try { return JSON.parse(node.textContent || '') } catch { return null } }).flatMap(value => Array.isArray(value) ? value : [value]).find(value => value?.['@type'] === 'JobPosting'
      && (!host.includes('indeed.com') || (clean(value.title).toLowerCase() === (indeedDisplayedTitle || indeedTitle).toLowerCase()
        && clean(value.hiringOrganization?.name).toLowerCase() === (indeedSelectedCompany || indeedCompany || indeedDetailsCompany || indeedHeaderCompany).toLowerCase())));
    const headingCandidates = [
      '.job-details-jobs-unified-top-card__job-title',
      '.jobs-unified-top-card__job-title',
      '[class*="top-card"] h1',
      '[data-job-id] h1',
      '[data-testid*="jobTitle"]',
      '[class*="JobInfoHeader-title"]',
      '[data-test-job-title]',
      '[class*="job-title"]',
      'h1'
    ]
      .flatMap(selector => queryAll(selector).map(node => clean(node.textContent)))
      .filter(value => value && value.length < 180 && !/^(jobs|search|home|preferences|notifications)$/i.test(value) && !/jobs based|jobs in|sort by|main content|notifications|skip to|results helpful|information helpful|add this job|match score|tailor your resume/i.test(value));
    const heading = linkedinTitle || headingCandidates.find(value => roleTitlePattern.test(value))
      || headingCandidates[0]
      || firstMatchingLine(/developer|engineer|designer|manager|analyst|specialist|intern|architect|consultant|scientist|director|lead/i);
    const pageTitle = clean(document.title.replace(/\s*\|\s*(LinkedIn|Indeed|Glassdoor).*$/i, ''));
    const selectors = host.includes('linkedin.com')
      ? { company: ['.job-details-jobs-unified-top-card__company-name', '.jobs-unified-top-card__company-name', '.topcard__org-name-link', '.job-details-jobs-unified-top-card__primary-description-container a[href*="/company/"]', 'a[href*="/company/"]'], location: ['.job-details-jobs-unified-top-card__primary-description-container', '.jobs-unified-top-card__primary-description', '.top-card-layout__second-subline .topcard__flavor--bullet'], description: ['.jobs-description__content', '.jobs-description-content__text', '.jobs-box__html-content', '[class*="jobs-description"]', '[class*="description__text"]', '[class*="description-content"]'] }
      : host.includes('indeed.com')
        ? { company: ['[data-testid="inlineHeader-companyName"]', '[data-testid="company-name"]'], location: ['[data-testid="inlineHeader-companyLocation"]'], description: ['#jobDescriptionText', '.simple-job-description-html', '[data-testid="viewjob-job-content"] .react-native-html-content'] }
        : host.includes('glassdoor.com')
          ? { company: ['[data-test="employerName"]', '[data-test="employer-name"]', '[data-test="employerNameLink"]', '[data-test="jobDetails-company"]', '[data-test="company-name"]', 'header[data-test="job-details-header"] h4'], location: ['[data-test="location"]', '[data-test="job-location"]', '[data-test="job-location-label"]'], description: ['[data-test="jobDescriptionContent"]', '[data-test="job-description"]', '#JobDescriptionContainer', '[class*="JobDescription"]', '[class*="JobDetails_jobDescription"]'] }
          : { company: ['[class*="company"], [data-company]'], location: ['[class*="location"], [data-location]'], description: ['[class*="description"], [id*="description"]'] };
    const titleParts = pageTitle.split(/\s+-\s+/).map(clean).filter(Boolean);
    // The same title often appears once in the results list and again in the
    // open detail panel. Use the last occurrence so nearby lines belong to
    // the selected job rather than the first result card.
    const titleIndex = heading ? visibleLines.lastIndexOf(heading) : -1;
    const beforeLines = titleIndex > 0 ? visibleLines.slice(Math.max(0, titleIndex - 6), titleIndex).reverse() : [];
    const nearbyLines = titleIndex >= 0 ? visibleLines.slice(titleIndex + 1, titleIndex + 8) : [];
    const nearbyTitle = clean(indeedDisplayedTitle || indeedTitle || heading);
    const companyFromNearby = nearbyLines.find(line => line.length < 100
      && line.toLowerCase() !== nearbyTitle.toLowerCase()
      && !roleTitlePattern.test(line)
      && !/^(easy apply|save|share|follow|apply|permanent|full-time|part-time)$/i.test(line)
      && !/\b(remote|hybrid|on-site|area|egypt|portugal|united states|kingdom|cairo|new cairo)\b/i.test(line));
    const companyBeforeHeading = beforeLines.find(line => line.length < 100 && !/^(jobs|home|search|easy apply|save|share|follow|apply)$/i.test(line) && !/\b(remote|hybrid|on-site|area|egypt|portugal|united states|kingdom|applicants?|hours?|days?)\b/i.test(line));
    // A title may repeat inside the description. Find the header's dated
    // location line across title occurrences, not the final occurrence only.
    const titleMetadataLocation = visibleLines.flatMap((line, index) => line === heading ? visibleLines.slice(index + 1, index + 5) : [])
      .find(line => /(?:·|•).*(?:ago|applicants?|people clicked apply)/i.test(line));
    const locationFromNearby = titleMetadataLocation || nearbyLines.find(line => /(?:·|•).*(?:ago|applicants?|people clicked apply)/i.test(line))
      || nearbyLines.find(line => /\b(remote|hybrid|on-site|area|egypt|portugal|united states|kingdom|cairo|lisbon|london)\b/i.test(line));
    const effectiveIndeedTitle = clean(indeedDisplayedTitle || (sameIndeedState ? indeedStateTitle : '') || indeedTitle || heading || jsonLd?.title);
    const isIndeedTitle = value => Boolean(effectiveIndeedTitle) && clean(value).toLowerCase() === effectiveIndeedTitle.toLowerCase();
    const indeedCompanyCandidates = [indeedSelectedCompany, indeedCompany, indeedDetailPanelCompany, indeedHeaderCompany, indeedCardCompany, companyFromNearby, indeedDetailsCompany, sameIndeedState ? indeedStateCompany : '']
      .map(clean)
      .filter(value => value && !isIndeedTitle(value)
        && !/^(apply|save|share|report job|permanent|full-time|part-time|easy apply)$/i.test(value)
        && !/^(remote|hybrid|on-site|cairo|new cairo|lisbon|portugal|egypt)$/i.test(value));
    const company = host.includes('indeed.com')
      ? indeedCompanyCandidates[0] || ''
      : clean(jsonLd?.hiringOrganization?.name || (host.includes('linkedin.com') ? (firstText(selectors.company) || companyBeforeHeading || companyFromNearby) : firstText(selectors.company)) || companyBeforeHeading || companyFromNearby || (titleParts.length > 1 ? titleParts[1] : '') || meta('og:site_name'));
    const structuredLocation = jsonLd?.jobLocation?.address?.addressLocality || '';
    const jobLocation = clean(host.includes('linkedin.com')
      ? (locationFromNearby || structuredLocation || firstText(selectors.location))
      : host.includes('indeed.com')
        ? (indeedSelectedLocation || indeedLocation || firstText(selectors.location) || structuredLocation || (initialStateMatches ? initialStateLocation : ''))
        : (structuredLocation || firstText(selectors.location)));
    const descriptionMarker = visibleLines.findIndex(line => /^(full job description|about (the )?job|job description)$/i.test(line));
    const descriptionLines = descriptionMarker >= 0
      ? visibleLines.slice(descriptionMarker + 1, descriptionMarker + 120)
      : visibleLines.slice(Math.max(0, titleIndex), titleIndex + 100);
    const footerIndex = descriptionLines.findIndex(line => /\b(?:report job|browse jobs|browse companies|privacy (?:center|and ad choices)|accessibility at indeed|terms|©\s*indeed)\b/i.test(line));
    const nearbyText = descriptionLines.slice(0, footerIndex >= 0 ? footerIndex : descriptionLines.length).join('\n');
    const looksLikeSource = value => /(?:sourceMappingURL|data-theme|--[a-z-]+\s*:|\{\s*--|\}\s*|#(?:[0-9a-f]{3}){1,2}\b|\(\(\)=>|webpack|function\s*\()/i.test(value);
    const trimJobFooter = value => {
      value = String(value || '');
      const footer = value.search(/\b(?:report job|browse jobs|browse companies|privacy (?:center|and ad choices)|accessibility at indeed|terms|©\s*indeed|see how you compare|candidates who clicked apply|exclusive job seeker insights|about the company)\b/i);
      return normalizeDescription(footer >= 0 ? value.slice(0, footer) : value);
    };
    const markerDescription = descriptionMarker >= 0 ? nearbyText : '';
    const description = [firstMarkup(selectors.description), host.includes('indeed.com') ? nearbyText : markerDescription, jsonLd?.description, sameIndeedState ? indeedStateDescription : '']
      .map(trimJobFooter)
      .filter(value => value && !looksLikeSource(value))
      .find(Boolean)
      ?.slice(0, 30000) || '';
    const positionTitle = host.includes('indeed.com')
      ? effectiveIndeedTitle
      : host.includes('linkedin.com')
        ? clean(heading || jsonLd?.title || titleParts[0])
        : clean(jsonLd?.title || heading || titleParts[0]);
    const normalizedLocation = clean(jobLocation)
      .split(/\s*(?:·|•|\||—)\s*/)[0]
      .replace(/\s+\d+\s+(?:minute|hour|day|week|month|year)s?\s+ago\b.*$/i, '')
      .replace(/\s+(?:over\s+)?\d+\s+(?:applicants?|people clicked apply)\b.*$/i, '')
      .trim();
    return { companyName: company, positionTitle, location: normalizedLocation, jobDescription: description, url: window.location.href };
  }});
  let value = result.map(item => item.result || {}).sort((a, b) => {
    const score = item => (item.companyName ? 2 : 0) + (item.positionTitle ? 2 : 0) + (item.jobDescription?.length > 100 ? 3 : item.jobDescription ? 1 : 0) + (item.location ? 1 : 0);
    return score(b) - score(a);
  })[0] || {};
  // A few job boards expose a mostly empty document to an injected isolated
  // frame while the visible page is still loading. Retry with a deliberately
  // small main-world reader before showing an empty form.
  const isIndeedPage = (() => { try { return new URL(tab.url || '').hostname.includes('indeed.com'); } catch { return false; } })();
  if (!value.blocked && ((!isIndeedPage && (!value.companyName || value.companyName === value.positionTitle)) || !value.positionTitle || !value.location || (value.jobDescription || '').length < 100)) {
    const fallback = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: () => {
      const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
      // Preserve line breaks for the marker and heading readers. Calling
      // `clean` first turns the entire document into one line and makes the
      // fallback silently select unrelated page text.
      const text = document.body?.innerText || document.documentElement?.innerText || '';
      const lines = text.split(/\n+/).map(clean).filter(line => line.length > 1);
      const headingCandidates = [...document.querySelectorAll('.job-details-jobs-unified-top-card__job-title,.jobs-unified-top-card__job-title,[class*="top-card"] h1,[data-job-id] h1,[data-testid*="jobTitle"],[class*="JobInfoHeader-title"],h1,h2,[role="heading"]')]
        .map(node => clean(node.textContent))
        .filter(line => line && line.length < 180 && !/jobs based|jobs in|sort by|main content|notifications|skip to|home|my network|results helpful|information helpful/i.test(line));
      const title = headingCandidates.find(line => /developer|engineer|designer|manager|analyst|specialist|intern|architect|consultant|scientist|director|lead|officer/i.test(line))
        || headingCandidates[0]
        || lines.find(line => /developer|engineer|designer|manager|analyst|specialist|intern|architect|consultant|scientist|director|lead|officer/i.test(line)) || '';
      const titleNode = [...document.querySelectorAll('h1,h2,[role="heading"]')]
        .find(node => clean(node.textContent) === title);
      let panel = titleNode;
      for (let i = 0; i < 5 && panel?.parentElement; i += 1) {
        panel = panel.parentElement;
        if ((panel.textContent || '').length > 80 && (panel.textContent || '').length < 5000) break;
      }
      const panelLines = (panel?.innerText || '').split(/\n+/).map(clean).filter(Boolean);
      const index = lines.indexOf(title);
      const before = index > 0 ? lines.slice(Math.max(0, index - 5), index).reverse() : [];
      const after = index >= 0 ? lines.slice(index + 1, index + 8) : [];
      const companyLink = panel?.querySelector?.('a[href*="/company/"],a[href*="/cmp/"],[data-testid*="company"]');
      const company = clean(companyLink?.textContent)
        || panelLines.find(line => line !== title && line.length < 100 && !/remote|hybrid|on-site|area|applicants?|hours?|days?|easy apply|save|apply|permanent|full-time/i.test(line))
        || after.find(line => line.length < 100 && !/remote|hybrid|on-site|area|applicants?|hours?|days?|easy apply|save|apply/i.test(line))
        || before.find(line => line.length < 100 && !/jobs based|sort by|remote|hybrid|on-site|area|applicants?|hours?|days?|easy apply|save|apply/i.test(line)) || '';
      const location = panelLines.find(line => /remote|hybrid|on-site|area|cairo|egypt|lisbon|portugal|london|united states/i.test(line))
        || after.find(line => /remote|hybrid|on-site|area|cairo|egypt|lisbon|portugal|london|united states/i.test(line)) || '';
      const markerText = text.search(/(?:full job description|about (?:the )?job|job description)/i);
      const rawDescription = markerText >= 0 ? text.slice(markerText).replace(/^(full job description|about (?:the )?job|job description)\s*/i, '') : '';
      const footerIndex = rawDescription.search(/\b(?:report job|browse jobs|browse companies|privacy (?:center|and ad choices)|accessibility at indeed|terms|©\s*indeed)\b/i);
      const description = (footerIndex >= 0 ? rawDescription.slice(0, footerIndex) : rawDescription).replace(/\s+/g, ' ').trim();
      return { companyName: company, positionTitle: title, location, jobDescription: description.slice(0, 30000), url: window.location.href };
    } });
    const candidate = fallback.map(item => item.result || {}).find(item => item.positionTitle || item.companyName || item.jobDescription);
    // A partial fallback must never overwrite a company/title already read
    // from the selected job. In particular, short descriptions are valid.
    if (candidate) {
      const candidateCompany = candidate.companyName?.trim();
      const candidateTitle = candidate.positionTitle?.trim();
      const validCompany = candidateCompany && candidateCompany.toLowerCase() !== (value.positionTitle || candidateTitle || '').toLowerCase();
      value = {
        ...value,
        companyName: value.companyName || (validCompany ? candidateCompany : ''),
        positionTitle: value.positionTitle || candidateTitle || '',
        location: value.location || candidate.location || '',
        jobDescription: value.jobDescription || candidate.jobDescription || '',
        url: value.url || candidate.url,
      };
    }
  }
  draft = { companyName: value.companyName || '', positionTitle: value.positionTitle || '', location: value.location || '', jobUrl: value.url || tab.url || '', jobDescription: value.jobDescription || '' };
  capturedPageUrl = tab.url || draft.jobUrl;
  capturedJobIdentity = await selectedJobIdentity(tab).catch(() => capturedPageUrl);
  sourceSite = new URL(draft.jobUrl).hostname;
  captureMethod = value.companyName && value.positionTitle && value.jobDescription ? (['linkedin.com', 'indeed.com', 'glassdoor.com'].some(site => sourceSite.includes(site)) ? 'adapter' : 'generic') : 'generic';
}

async function selectedJobIdentity(tab) {
  if (!tab?.id) return tab?.url || '';
  const result = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', func: () => {
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
    const host = location.hostname.toLowerCase();
    const selected = host.includes('indeed.com')
      ? document.querySelector('[data-jk][aria-pressed="true"], a[aria-pressed="true"][href*="/viewjob"], [aria-pressed="true"][id^="job_"]')?.getAttribute('data-jk')
        || new URL(location.href).searchParams.get('vjk')
      : host.includes('glassdoor.com')
        ? document.querySelector('[id^="jd-job-title-"]')?.id
          || clean(document.querySelector('[data-test="job-details-header"] h1')?.textContent)
        : host.includes('linkedin.com')
          ? clean(document.querySelector('.job-details-jobs-unified-top-card__job-title, .jobs-unified-top-card__job-title, [class*="top-card"] h1')?.textContent)
          : clean(document.querySelector('h1')?.textContent);
    return `${location.href}|${selected || ''}`;
  } });
  return result[0]?.result || tab.url || '';
}

function renderForm(notice = '') {
  setView(`${notice ? `<div class="notice">${escapeHtml(notice)}</div>` : ''}<p>Review the extracted job, or enter the details manually for unsupported websites.</p><div class="field"><label for="company">Company</label><input id="company" value="${escapeHtml(draft.companyName)}"></div><div class="field"><label for="position">Position</label><input id="position" value="${escapeHtml(draft.positionTitle)}"></div><div class="field"><label for="location">Location</label><input id="location" value="${escapeHtml(draft.location)}"></div><div class="field"><label for="url">Job URL</label><input id="url" type="url" value="${escapeHtml(draft.jobUrl)}"></div><div class="field"><label for="description">Job description <span class="muted">(minimum 100 characters)</span></label><textarea id="description">${escapeHtml(draft.jobDescription)}</textarea></div><button id="save">Save to Wenmi</button><button class="secondary" id="refresh">Refresh job</button><button class="secondary" id="manual">Use manual entry</button>`);
  document.getElementById('save').onclick = save;
  document.getElementById('refresh').onclick = () => refreshCapture('Job details refreshed.');
  document.getElementById('manual').onclick = () => { captureMethod = 'manual'; renderForm('Manual entry is ready. Add or correct the job details below.'); };
}

async function refreshCapture(notice) {
  if (refreshInProgress) return;
  refreshInProgress = true;
  try {
    await extractFromPage();
    renderForm(draft.jobDescription.length < 100 ? 'The selected job changed, but its description needs review.' : notice);
  } catch { /* Keep the current editable draft if a site is still rendering. */ }
  finally { refreshInProgress = false; }
}

function watchSelectedJob() {
  if (watchTimer) return;
  watchTimer = setInterval(async () => {
    if (refreshInProgress) return;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url) return;
    const identity = await selectedJobIdentity(tab).catch(() => tab.url);
    if (identity && capturedJobIdentity && identity !== capturedJobIdentity) {
      // Glassdoor can change its details panel without changing the URL, while
      // Indeed and LinkedIn normally update the query string. Track both.
      capturedJobIdentity = identity;
      setTimeout(() => refreshCapture('Detected a new selected job. Details refreshed.'), 350);
    }
  }, 1000);
}

async function save() {
  draft = { companyName: document.getElementById('company').value.trim(), positionTitle: document.getElementById('position').value.trim(), location: document.getElementById('location').value.trim(), jobUrl: document.getElementById('url').value.trim(), jobDescription: document.getElementById('description').value.trim() };
  if (!draft.companyName || !draft.positionTitle || draft.jobDescription.length < 100) return renderForm('Company, position, and a job description of at least 100 characters are required.');
  setView('<p>Saving job to Wenmi…</p>');
  try { const payload = { ...draft, jobUrl: draft.jobUrl || undefined, sourceSite, captureMethod }; const result = await api('/extension/jobs/capture', { method: 'POST', body: JSON.stringify(payload) }); renderSuccess(result); } catch (error) { errorView(error.message); document.getElementById('retry').onclick = () => renderForm(); }
}

function renderSuccess(result) {
  const duplicate = result.status === 'existing';
  setView(`<div class="success"><strong>${duplicate ? 'Already saved' : 'Job saved'}</strong><br>${duplicate ? 'This job was already in your Wenmi workspace.' : 'The job is in your Saved column.'}</div><button id="open">Open in Wenmi</button><button class="secondary" id="analyze">Analyze match</button>`);
  document.getElementById('open').onclick = () => chrome.tabs.create({ url: `${APP_URL}/?jobId=${encodeURIComponent(result.jobId)}` });
  document.getElementById('analyze').onclick = async () => { document.getElementById('analyze').disabled = true; try { await api(`/jobs/${result.jobId}/analyze`, { method: 'POST' }); document.getElementById('analyze').textContent = 'Analysis started'; } catch (error) { document.getElementById('analyze').textContent = error.message; } };
}

async function start() {
  setView('<p>Connecting to Wenmi…</p>');
  if (!await loadToken()) { setView('<p>Connect this extension to your Wenmi account to save jobs.</p><button id="connect">Connect Wenmi</button>'); document.getElementById('connect').onclick = async () => { try { await connect(); await beginCapture(); } catch (error) { errorView(error.message); } }; return; }
  await beginCapture();
}

async function beginCapture() { try { await extractFromPage(); renderForm(draft.jobDescription.length < 100 ? 'This page could not be fully read. Complete the missing details manually.' : 'Review the extracted details before saving.'); watchSelectedJob(); } catch (error) { draft = { companyName: '', positionTitle: '', location: '', jobUrl: '', jobDescription: '' }; renderForm('Couldn’t read this page. Enter the job details manually.'); } }
start();
