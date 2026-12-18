import fs from 'node:fs';
import path from 'node:path';
import { PDFParse } from 'pdf-parse';
import mammoth from 'mammoth';
import { LlmClient } from '../llm/client.js';
import { extractKnownKeywords } from './ats.js';

/**
 * Extracts plain text from an uploaded resume buffer (.pdf, .docx, .txt, .md, .json).
 */
export async function extractResumeText(buffer, filename = 'resume.pdf') {
  const ext = path.extname(filename).toLowerCase();

  if (ext === '.pdf') {
    const parser = new PDFParse({ data: buffer });
    try {
      const result = await parser.getText();
      return String(result?.text || '').trim();
    } finally {
      await parser.destroy().catch(() => {});
    }
  }

  if (ext === '.docx') {
    const result = await mammoth.extractRawText({ buffer });
    return String(result?.value || '').trim();
  }

  return buffer.toString('utf8').trim();
}

/**
 * Deterministic fallback parser so real uploaded resumes work even before an LLM is configured.
 */
export function heuristicParseResumeText(rawText) {
  const text = String(rawText || '').replace(/\r/g, '');
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const email = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/)?.[0] || '';
  const phone =
    text.match(/(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}|\d{10})/)?.[0] || '';
  const linkedin = text.match(/https?:\/\/(?:www\.)?linkedin\.com\/in\/[^\s|,)]+/i)?.[0] ||
    (text.match(/linkedin\.com\/in\/[^\s|,)]+/i)?.[0] ? `https://${text.match(/linkedin\.com\/in\/[^\s|,)]+/i)[0]}` : '');
  const github = text.match(/https?:\/\/(?:www\.)?github\.com\/[^\s|,)]+/i)?.[0] ||
    (text.match(/github\.com\/[^\s|,)]+/i)?.[0] ? `https://${text.match(/github\.com\/[^\s|,)]+/i)[0]}` : '');

  // First non-contact line is almost always the candidate's full name
  const fullName =
    lines.find((l) => l.length >= 3 && l.length <= 50 && !l.includes('@') && !/http|linkedin|github|resume/i.test(l)) ||
    'Candidate';

  const extractedSkills = extractKnownKeywords(text);
  const bulletLines = lines
    .filter((l) => /^[•\-*]/.test(l) || l.length > 45)
    .map((l) => l.replace(/^[•\-*]\s*/, '').trim())
    .filter((l) => !l.includes(email) && l !== fullName)
    .slice(0, 12);

  // Try to split sections crudely for experience/education fallback
  const sections = splitResumeSections(lines);

  return {
    basics: {
      fullName,
      email,
      phone,
      location: extractLocation(lines.slice(0, 6).join(' ')) || '',
      workAuthorization: '',
      linkedin,
      github,
      portfolio: '',
      targetTitles: [],
      summary: sections.summary || bulletLines.slice(0, 2).join(' '),
    },
    skills: {
      core: extractedSkills,
    },
    experience: sections.experience.length
      ? sections.experience
      : [
          {
            company: 'Experience (Extracted from Resume)',
            title: 'Software Engineer',
            location: '',
            startDate: '',
            endDate: '',
            highlights: bulletLines.slice(0, 6),
          },
        ],
    projects: sections.projects,
    education: sections.education,
    applicationAnswers: {
      whyThisCompany: '',
      noticePeriod: '',
      salaryExpectation: '',
      relocation: '',
      requireSponsorship: '',
    },
    rawResumeText: text,
  };
}

function extractLocation(headerText) {
  const m = headerText.match(/\b([A-Z][a-z]+(?:\s[A-Z][a-z]+)*,\s*(?:[A-Z]{2}|India|USA|UK|Canada))\b/);
  return m ? m[1] : '';
}

function splitResumeSections(lines) {
  const headingMap = {
    summary: /^(summary|profile|about|objective)\b/i,
    experience: /^(experience|work experience|employment|internship|career)\b/i,
    projects: /^(projects|personal projects|key projects)\b/i,
    education: /^(education|academic)\b/i,
  };

  let current = 'header';
  const buckets = { summary: [], experience: [], projects: [], education: [] };

  for (const line of lines) {
    let matchedHeading = false;
    if (line.length < 36) {
      for (const [sec, re] of Object.entries(headingMap)) {
        if (re.test(line.replace(/[:\-]/g, '').trim())) {
          current = sec;
          matchedHeading = true;
          break;
        }
      }
    }
    if (!matchedHeading && buckets[current]) {
      buckets[current].push(line);
    }
  }

  const expBullets = buckets.experience
    .map((l) => l.replace(/^[•\-*]\s*/, '').trim())
    .filter((l) => l.length > 20);

  return {
    summary: buckets.summary.join(' ').slice(0, 500),
    experience: expBullets.length
      ? [
          {
            company: 'From Uploaded Resume',
            title: 'Experience',
            location: '',
            startDate: '',
            endDate: '',
            highlights: expBullets.slice(0, 10),
          },
        ]
      : [],
    projects: buckets.projects.length
      ? [
          {
            name: 'Projects',
            tech: extractKnownKeywords(buckets.projects.join(' ')),
            description: buckets.projects.join(' ').slice(0, 400),
          },
        ]
      : [],
    education: buckets.education.length
      ? [
          {
            institution: buckets.education[0] || '',
            degree: buckets.education[1] || buckets.education[0] || '',
            graduationDate: buckets.education.join(' ').match(/\b(19|20)\d{2}\b/)?.[0] || '',
          },
        ]
      : [],
  };
}

/**
 * Parses an uploaded generic resume into the structured profile schema using LLM + fallback.
 */
export async function parseUploadedResume({ buffer, filename, rawText = null, llm = new LlmClient() }) {
  const text = rawText ?? (await extractResumeText(buffer, filename));
  if (!text || text.length < 40) {
    throw new Error('Could not extract readable text from the uploaded resume file.');
  }

  // If user uploaded JSON profile directly
  if (filename.toLowerCase().endsWith('.json')) {
    const parsed = JSON.parse(text);
    return { profile: parsed, usedLlm: false, rawText: text };
  }

  try {
    const parsed = await llm.completeJson({
      system:
        'Parse a candidate resume into clean structured JSON. Preserve ONLY facts, companies, dates, skills, and metrics actually present in the resume text. Do NOT invent anything.',
      prompt: `Parse this resume into JSON with this exact schema:
{
  "basics": {
    "fullName": "",
    "email": "",
    "phone": "",
    "location": "",
    "workAuthorization": "",
    "linkedin": "",
    "github": "",
    "portfolio": "",
    "targetTitles": [""],
    "summary": ""
  },
  "skills": {
    "languages": [],
    "frameworks": [],
    "databases": [],
    "cloudAndInfra": [],
    "practices": []
  },
  "experience": [
    {
      "company": "",
      "title": "",
      "location": "",
      "startDate": "",
      "endDate": "",
      "highlights": [""]
    }
  ],
  "projects": [
    { "name": "", "tech": [], "description": "" }
  ],
  "education": [
    { "institution": "", "degree": "", "graduationDate": "" }
  ]
}

RESUME TEXT:
${text.slice(0, 14000)}`,
      temperature: 0.1,
    });

    // Ensure rawResumeText & fallback contact info are preserved
    const fallback = heuristicParseResumeText(text);
    const merged = {
      basics: {
        ...fallback.basics,
        ...(parsed.basics || {}),
        fullName: parsed.basics?.fullName || fallback.basics.fullName,
        email: parsed.basics?.email || fallback.basics.email,
        phone: parsed.basics?.phone || fallback.basics.phone,
        linkedin: parsed.basics?.linkedin || fallback.basics.linkedin,
        github: parsed.basics?.github || fallback.basics.github,
      },
      skills: parsed.skills && Object.keys(parsed.skills).length ? parsed.skills : fallback.skills,
      experience: Array.isArray(parsed.experience) && parsed.experience.length ? parsed.experience : fallback.experience,
      projects: Array.isArray(parsed.projects) ? parsed.projects : fallback.projects,
      education: Array.isArray(parsed.education) ? parsed.education : fallback.education,
      applicationAnswers: fallback.applicationAnswers,
      rawResumeText: text,
      sourceFilename: filename,
      updatedAt: new Date().toISOString(),
    };

    return { profile: merged, usedLlm: true, rawText: text };
  } catch {
    const profile = {
      ...heuristicParseResumeText(text),
      sourceFilename: filename,
      updatedAt: new Date().toISOString(),
    };
    return { profile, usedLlm: false, rawText: text };
  }
}
