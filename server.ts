import crypto from 'crypto';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { and, desc, eq, or, sql } from 'drizzle-orm';
import { db } from './src/db/index.ts';
import {
  adminLogs,
  applications,
  brandProfiles,
  campaigns,
  collaborations,
  commissionLedger,
  conversations,
  creatorProfiles,
  deliverables,
  messages,
  notifications,
  payments,
  payouts,
  platformSettings,
  refunds,
  reports,
  reviews,
  socialAccounts,
  users,
} from './src/db/schema.ts';
import { ensureSeeded } from './src/db/seed.ts';
import { requireAuth, requireRole, type AuthRequest } from './src/middleware/auth.ts';
import {
  isValidMaharashtraCity,
  MAHARASHTRA_CITIES,
} from './src/constants/maharashtra.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const WEBHOOK_SECRET =
  process.env['PAYMENT_WEBHOOK_SECRET'] ||
  crypto.createHash('sha256').update('aaplacreator-mh-webhook-secret-key').digest('hex');

function validateSafeUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/src/assets/')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Only http:// and https:// URLs are permitted.');
    }
    return parsed.toString();
  } catch {
    throw new Error('Invalid URL format. Please provide a valid https:// link.');
  }
}

async function getActiveCommissionRatePct(): Promise<number> {
  const rows = await db
    .select()
    .from(platformSettings)
    .where(eq(platformSettings.settingKey, 'commission_rate_pct'))
    .limit(1);
  if (rows.length === 0) return 5.0;
  const parsed = Number.parseFloat(rows[0].settingValue);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 50 ? parsed : 5.0;
}

/**
 * Authoritative server-side commission calculation.
 * Never trust client-submitted commission or payout figures.
 */
function calculateServerCommissionSplit(agreedAmountInr: number, commissionRatePct: number) {
  const cleanAgreed = Math.max(100, Math.round(agreedAmountInr));
  const platformCommissionInr = Math.round((cleanAgreed * commissionRatePct) / 100);
  const creatorPayoutInr = cleanAgreed - platformCommissionInr;
  const gatewayFeeDisclosedInr = Math.round(cleanAgreed * 0.02); // Separately disclosed 2% payment provider fee
  const gstDisclosedInr = Math.round(gatewayFeeDisclosedInr * 0.18); // Separately disclosed 18% GST on gateway fee
  return {
    agreedAmountInr: cleanAgreed,
    commissionRatePct: commissionRatePct.toFixed(2),
    platformCommissionInr,
    creatorPayoutInr,
    gatewayFeeDisclosedInr,
    gstDisclosedInr,
    totalBrandChargeInr: cleanAgreed + gatewayFeeDisclosedInr + gstDisclosedInr,
  };
}

// Simple in-memory rate limiter per IP
const rateLimitMap = new Map<string, { count: number; windowStart: number }>();
function apiRateLimiter(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  const ip = req.ip || 'local';
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  if (!entry || now - entry.windowStart > 60_000) {
    rateLimitMap.set(ip, { count: 1, windowStart: now });
    next();
    return;
  }
  entry.count += 1;
  if (entry.count > 240) {
    res.status(429).json({ error: 'Too many requests. Please slow down.' });
    return;
  }
  next();
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api', apiRateLimiter);

  // Ensure initial Maharashtra marketplace data is seeded on first API request
  app.use('/api', async (_req, _res, next) => {
    await ensureSeeded();
    next();
  });

  // ============================================================================
  // 1. PUBLIC MARKETPLACE & REAL DATABASE STATISTICS
  // ============================================================================
  app.get('/api/public/Bootstrap', async (_req, res) => {
    try {
      const ratePct = await getActiveCommissionRatePct();

      const allCreators = await db
        .select({
          id: creatorProfiles.id,
          userId: creatorProfiles.userId,
          fullName: creatorProfiles.fullName,
          avatarUrl: creatorProfiles.avatarUrl,
          city: creatorProfiles.city,
          district: creatorProfiles.district,
          category: creatorProfiles.category,
          instagramUsername: creatorProfiles.instagramUsername,
          instagramUrl: creatorProfiles.instagramUrl,
          youtubeUrl: creatorProfiles.youtubeUrl,
          followersCount: creatorProfiles.followersCount,
          avgViews: creatorProfiles.avgViews,
          languages: creatorProfiles.languages,
          bio: creatorProfiles.bio,
          pricingInr: creatorProfiles.pricingInr,
          portfolioItemsJson: creatorProfiles.portfolioItemsJson,
          verificationStatus: creatorProfiles.verificationStatus,
          profileCompletion: creatorProfiles.profileCompletion,
        })
        .from(creatorProfiles)
        .orderBy(desc(creatorProfiles.followersCount));

      const allBrands = await db.select().from(brandProfiles);
      const brandMap = new Map(allBrands.map((b) => [b.userId, b]));

      const allCampaigns = await db
        .select()
        .from(campaigns)
        .orderBy(desc(campaigns.createdAt));

      const enrichedCampaigns = allCampaigns
        .filter((c) => c.status === 'ACTIVE' || c.status === 'COMPLETED')
        .map((c) => {
          const brand = brandMap.get(c.brandUserId);
          const split = calculateServerCommissionSplit(c.budgetInr, ratePct);
          return {
            ...c,
            brandName: brand?.businessName ?? 'Maharashtra Verified Brand',
            brandLogo: brand?.logoUrl ?? '',
            brandVerified: brand?.verificationStatus === 'VERIFIED',
            commissionPreview: split,
          };
        });

      const settledPayouts = await db
        .select()
        .from(payouts)
        .where(eq(payouts.status, 'SETTLED'));

      const recognizedLedger = await db.select().from(commissionLedger);

      const totalSettledCreatorEarningsInr = settledPayouts.reduce(
        (acc, p) => acc + p.netPayoutInr,
        0,
      );
      const totalRecognizedCommissionInr = recognizedLedger.reduce(
        (acc, l) => acc + l.commissionAmountInr,
        0,
      );

      const allReviews = await db
        .select()
        .from(reviews)
        .orderBy(desc(reviews.createdAt));

      res.json({
        commissionRatePct: ratePct,
        stats: {
          totalCreators: allCreators.length,
          verifiedCreators: allCreators.filter((c) => c.verificationStatus === 'VERIFIED').length,
          totalBrands: allBrands.length,
          activeCampaigns: allCampaigns.filter((c) => c.status === 'ACTIVE').length,
          settledCollaborations: settledPayouts.length,
          totalSettledCreatorEarningsInr,
          totalRecognizedCommissionInr,
        },
        campaigns: enrichedCampaigns,
        creators: allCreators,
        reviews: allReviews,
        cities: MAHARASHTRA_CITIES,
      });
    } catch (error) {
      console.error('Public bootstrap failed:', error);
      res.status(500).json({ error: 'Unable to load marketplace data.' });
    }
  });

  // Server-side commission preview endpoint
  app.get('/api/commission/calculate', async (req, res) => {
    try {
      const rawAmount = Number(req.query['amount'] || 10000);
      const ratePct = await getActiveCommissionRatePct();
      const split = calculateServerCommissionSplit(rawAmount, ratePct);
      res.json(split);
    } catch (error) {
      console.error('Commission preview calculation failed:', error);
      res.status(500).json({ error: 'Could not calculate commission breakdown.' });
    }
  });

  // ============================================================================
  // 2. SESSION, ONBOARDING & PROFILE MANAGEMENT
  // ============================================================================
  app.get('/api/me', requireAuth, async (req: AuthRequest, res) => {
    try {
      const authUser = req.authUser!;
      const [userRow] = await db
        .select()
        .from(users)
        .where(eq(users.id, authUser.id))
        .limit(1);

      const [creatorProfile] = await db
        .select()
        .from(creatorProfiles)
        .where(eq(creatorProfiles.userId, authUser.id))
        .limit(1);

      const [brandProfile] = await db
        .select()
        .from(brandProfiles)
        .where(eq(brandProfiles.userId, authUser.id))
        .limit(1);

      const userNotifications = await db
        .select()
        .from(notifications)
        .where(eq(notifications.userId, authUser.id))
        .orderBy(desc(notifications.createdAt));

      const socialRows = await db
        .select()
        .from(socialAccounts)
        .where(eq(socialAccounts.creatorUserId, authUser.id));

      res.json({
        user: userRow,
        creatorProfile: creatorProfile ?? null,
        brandProfile: brandProfile ?? null,
        socialAccounts: socialRows,
        notifications: userNotifications,
      });
    } catch (error) {
      console.error('Failed to fetch user session:', error);
      res.status(500).json({ error: 'Failed to load account profile.' });
    }
  });

  // Role onboarding (Creator or Brand ONLY — NEVER Admin via public registration)
  app.post('/api/onboarding/role', requireAuth, async (req: AuthRequest, res) => {
    try {
      const authUser = req.authUser!;
      const { requestedRole, languagePref, isAgeVerified } = req.body;

      if (requestedRole === 'ADMIN') {
        res.status(403).json({
          error: 'Security Policy: Admin role cannot be assigned through public registration.',
        });
        return;
      }

      if (requestedRole !== 'CREATOR' && requestedRole !== 'BRAND') {
        res.status(400).json({ error: 'Please select either CREATOR or BRAND.' });
        return;
      }

      if (!isAgeVerified) {
        res.status(400).json({
          error: '18+ Age Eligibility Required: You must confirm you are at least 18 years old.',
        });
        return;
      }

      const nextRole = authUser.role === 'ADMIN' ? 'ADMIN' : requestedRole;
      const [updated] = await db
        .update(users)
        .set({
          role: nextRole,
          languagePref: ['en', 'mr', 'hi'].includes(languagePref) ? languagePref : 'en',
          isAgeVerified: true,
          updatedAt: new Date(),
        })
        .where(eq(users.id, authUser.id))
        .returning();

      res.json({ user: updated });
    } catch (error) {
      console.error('Role onboarding failed:', error);
      res.status(500).json({ error: 'Could not update account role.' });
    }
  });

  // Update Creator Profile & Portfolio
  app.put('/api/creator/profile', requireAuth, async (req: AuthRequest, res) => {
    try {
      const authUser = req.authUser!;
      const {
        fullName,
        dob,
        city,
        category,
        instagramUsername,
        instagramUrl,
        youtubeUrl,
        otherSocials,
        followersCount,
        avgViews,
        languages,
        bio,
        pricingInr,
        portfolioItems,
      } = req.body;

      if (!fullName || String(fullName).trim().length < 2) {
        res.status(400).json({ error: 'Full name is required.' });
        return;
      }
      if (!isValidMaharashtraCity(String(city || 'Pune'))) {
        res.status(400).json({
          error: 'Only cities and districts within Maharashtra are supported in the initial launch.',
        });
        return;
      }

      // Check 18+ age eligibility on DOB
      if (dob) {
        const birthDate = new Date(dob);
        const ageYears = (Date.now() - birthDate.getTime()) / (365.25 * 24 * 3600 * 1000);
        if (ageYears < 18) {
          res.status(400).json({
            error: 'AaplaCreator requires creators to be 18+ years old to enter paid agreements.',
          });
          return;
        }
      }

      const safeInstaUrl = validateSafeUrl(instagramUrl || '');
      const safeYtUrl = validateSafeUrl(youtubeUrl || '');
      const safeOtherUrl = validateSafeUrl(otherSocials || '');

      const matchedCity = MAHARASHTRA_CITIES.find(
        (c) => c.city.toLowerCase() === String(city).trim().toLowerCase(),
      );

      const cleanPortfolio = Array.isArray(portfolioItems)
        ? portfolioItems.map((item: { title?: string; url?: string; platform?: string; views?: string }) => ({
            title: String(item.title || 'Portfolio Video').slice(0, 120),
            url: validateSafeUrl(String(item.url || '')),
            platform: String(item.platform || 'Instagram Reel').slice(0, 40),
            views: String(item.views || '').slice(0, 40),
          }))
        : [];

      const existing = await db
        .select()
        .from(creatorProfiles)
        .where(eq(creatorProfiles.userId, authUser.id))
        .limit(1);

      const values = {
        userId: authUser.id,
        fullName: String(fullName).trim(),
        dob: String(dob || '1998-05-14'),
        city: matchedCity?.city ?? 'Pune',
        district: matchedCity?.district ?? 'Pune',
        state: 'Maharashtra',
        category: String(category || 'Lifestyle'),
        instagramUsername: String(instagramUsername || '').trim(),
        instagramUrl: safeInstaUrl,
        youtubeUrl: safeYtUrl,
        otherSocials: safeOtherUrl,
        followersCount: Math.max(0, Math.round(Number(followersCount) || 0)),
        avgViews: Math.max(0, Math.round(Number(avgViews) || 0)),
        languages: String(languages || 'Marathi, English'),
        bio: String(bio || '').trim(),
        pricingInr: Math.max(500, Math.round(Number(pricingInr) || 5000)),
        portfolioItemsJson: JSON.stringify(cleanPortfolio),
        profileCompletion: 100,
      };

      let saved;
      if (existing.length > 0) {
        const [updated] = await db
          .update(creatorProfiles)
          .set(values)
          .where(eq(creatorProfiles.userId, authUser.id))
          .returning();
        saved = updated;
      } else {
        const [inserted] = await db.insert(creatorProfiles).values(values).returning();
        saved = inserted;
      }

      res.json({ creatorProfile: saved });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Could not update creator profile.';
      res.status(400).json({ error: msg });
    }
  });

  // Update Brand Profile
  app.put('/api/brand/profile', requireAuth, async (req: AuthRequest, res) => {
    try {
      const authUser = req.authUser!;
      const {
        businessName,
        ownerName,
        contactEmail,
        phone,
        category,
        city,
        address,
        website,
        instagramPage,
        gstin,
        verificationDocsUrl,
      } = req.body;

      if (!businessName || String(businessName).trim().length < 2) {
        res.status(400).json({ error: 'Business name is required.' });
        return;
      }
      if (!isValidMaharashtraCity(String(city || 'Mumbai'))) {
        res.status(400).json({
          error: 'Brand city must be within Maharashtra for the initial regional launch.',
        });
        return;
      }

      const matchedCity = MAHARASHTRA_CITIES.find(
        (c) => c.city.toLowerCase() === String(city).trim().toLowerCase(),
      );

      const safeWebsite = validateSafeUrl(website || '');
      const safeDocsUrl = validateSafeUrl(verificationDocsUrl || '');

      const existing = await db
        .select()
        .from(brandProfiles)
        .where(eq(brandProfiles.userId, authUser.id))
        .limit(1);

      const values = {
        userId: authUser.id,
        businessName: String(businessName).trim(),
        ownerName: String(ownerName || '').trim(),
        contactEmail: String(contactEmail || authUser.email).trim(),
        phone: String(phone || '').trim(),
        category: String(category || 'Food'),
        city: matchedCity?.city ?? 'Mumbai',
        district: matchedCity?.district ?? 'Mumbai City',
        state: 'Maharashtra',
        address: String(address || '').trim(),
        website: safeWebsite,
        instagramPage: String(instagramPage || '').trim(),
        gstin: String(gstin || '').trim().toUpperCase(),
        verificationDocsUrl: safeDocsUrl,
      };

      let saved;
      if (existing.length > 0) {
        const [updated] = await db
          .update(brandProfiles)
          .set(values)
          .where(eq(brandProfiles.userId, authUser.id))
          .returning();
        saved = updated;
      } else {
        const [inserted] = await db.insert(brandProfiles).values(values).returning();
        saved = inserted;
      }

      res.json({ brandProfile: saved });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Could not update business profile.';
      res.status(400).json({ error: msg });
    }
  });

  // Account Deletion Control (Legal & Trust requirement)
  app.delete('/api/account', requireAuth, async (req: AuthRequest, res) => {
    try {
      const authUser = req.authUser!;
      await db
        .update(users)
        .set({ status: 'DELETED', updatedAt: new Date() })
        .where(eq(users.id, authUser.id));
      res.json({ success: true, message: 'Your account has been scheduled for deletion.' });
    } catch (error) {
      console.error('Account deletion failed:', error);
      res.status(500).json({ error: 'Unable to delete account.' });
    }
  });

  // ============================================================================
  // 3. CAMPAIGNS & CREATOR APPLICATIONS (Preventing Out-of-State & Duplicates)
  // ============================================================================
  app.post(
    '/api/campaigns',
    requireAuth,
    requireRole(['BRAND', 'ADMIN']),
    async (req: AuthRequest, res) => {
      try {
        const authUser = req.authUser!;
        const {
          title,
          description,
          city,
          category,
          budgetInr,
          requiredCreators,
          platform,
          contentFormat,
          deliverablesSpec,
          applicationDeadline,
          submissionDeadline,
          conditions,
          language,
          audienceRange,
        } = req.body;

        if (!title || String(title).trim().length < 5) {
          res.status(400).json({ error: 'Campaign title must be at least 5 characters.' });
          return;
        }
        if (!isValidMaharashtraCity(String(city || ''))) {
          res.status(400).json({
            error:
              'Launch Region Restriction: Campaigns outside Maharashtra are not permitted.',
          });
          return;
        }

        const cleanBudget = Math.round(Number(budgetInr) || 0);
        if (cleanBudget < 1000) {
          res.status(400).json({ error: 'Minimum campaign budget is ₹1,000.' });
          return;
        }

        const matchedCity = MAHARASHTRA_CITIES.find(
          (c) => c.city.toLowerCase() === String(city).trim().toLowerCase(),
        )!;

        const [created] = await db
          .insert(campaigns)
          .values({
            brandUserId: authUser.id,
            title: String(title).trim(),
            description: String(description || '').trim(),
            city: matchedCity.city,
            district: matchedCity.district,
            state: 'Maharashtra',
            category: String(category || 'Lifestyle'),
            budgetInr: cleanBudget,
            requiredCreators: Math.max(1, Math.round(Number(requiredCreators) || 1)),
            platform: String(platform || 'Instagram'),
            contentFormat: String(contentFormat || 'Instagram Reel'),
            deliverablesSpec: String(deliverablesSpec || '1 Reel + 2 Stories').trim(),
            applicationDeadline: String(applicationDeadline || '2027-01-15'),
            submissionDeadline: String(submissionDeadline || '2027-01-30'),
            conditions: String(conditions || 'Must include ASCI #Ad disclosure.').trim(),
            language: String(language || 'Marathi'),
            audienceRange: String(audienceRange || '25K - 100K'),
            imageUrl: '/src/assets/images/campaign_pune_specialty_coffee_1796907672013.jpg',
            status: 'ACTIVE',
          })
          .returning();

        res.status(201).json({ campaign: created });
      } catch (error) {
        console.error('Campaign creation failed:', error);
        res.status(500).json({ error: 'Could not create campaign.' });
      }
    },
  );

  // Creator applies to campaign (with duplicate prevention)
  app.post(
    '/api/campaigns/:id/apply',
    requireAuth,
    requireRole(['CREATOR', 'ADMIN']),
    async (req: AuthRequest, res) => {
      try {
        const authUser = req.authUser!;
        const campaignId = Number(req.params['id']);
        const { proposedFeeInr, pitchMessage, sampleWorkUrl } = req.body;

        const [camp] = await db
          .select()
          .from(campaigns)
          .where(eq(campaigns.id, campaignId))
          .limit(1);

        if (!camp || camp.status !== 'ACTIVE') {
          res.status(404).json({ error: 'Campaign is not active or does not exist.' });
          return;
        }

        // Check duplicate application
        const existingApp = await db
          .select()
          .from(applications)
          .where(
            and(
              eq(applications.campaignId, campaignId),
              eq(applications.creatorUserId, authUser.id),
            ),
          )
          .limit(1);

        if (existingApp.length > 0) {
          res.status(409).json({
            error: 'Duplicate Application Prevented: You have already applied to this campaign.',
          });
          return;
        }

        const fee = Math.max(500, Math.round(Number(proposedFeeInr) || camp.budgetInr));
        const safeSample = validateSafeUrl(sampleWorkUrl || '');
        const ratePct = await getActiveCommissionRatePct();
        const split = calculateServerCommissionSplit(fee, ratePct);

        const [createdApp] = await db
          .insert(applications)
          .values({
            campaignId,
            creatorUserId: authUser.id,
            proposedFeeInr: fee,
            pitchMessage: String(pitchMessage || 'Interested in collaborating on this campaign.').trim(),
            sampleWorkUrl: safeSample,
            status: 'Applied',
          })
          .returning();

        await db.insert(notifications).values({
          userId: camp.brandUserId,
          type: 'APPLICATION_RECEIVED',
          title: `New Creator Application for "${camp.title}"`,
          message: `Proposed collaboration fee: ₹${fee.toLocaleString('en-IN')} (Creator 95%: ₹${split.creatorPayoutInr.toLocaleString('en-IN')}, Platform 5%: ₹${split.platformCommissionInr.toLocaleString('en-IN')}).`,
        });

        res.status(201).json({ application: createdApp, commissionSplit: split });
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Could not submit application.';
        res.status(400).json({ error: msg });
      }
    },
  );

  // Brand reviews application: Shortlist, Accept (creates Collaboration), or Reject
  app.post(
    '/api/applications/:id/decision',
    requireAuth,
    requireRole(['BRAND', 'ADMIN']),
    async (req: AuthRequest, res) => {
      try {
        const authUser = req.authUser!;
        const appId = Number(req.params['id']);
        const { decision } = req.body; // 'Shortlisted' | 'Accepted' | 'Rejected'

        if (!['Shortlisted', 'Accepted', 'Rejected'].includes(decision)) {
          res.status(400).json({ error: 'Invalid application decision.' });
          return;
        }

        const [appRow] = await db
          .select()
          .from(applications)
          .where(eq(applications.id, appId))
          .limit(1);

        if (!appRow) {
          res.status(404).json({ error: 'Application not found.' });
          return;
        }

        const [camp] = await db
          .select()
          .from(campaigns)
          .where(eq(campaigns.id, appRow.campaignId))
          .limit(1);

        if (!camp || (camp.brandUserId !== authUser.id && authUser.role !== 'ADMIN')) {
          res.status(403).json({ error: 'You are not authorized to manage this campaign.' });
          return;
        }

        const [updatedApp] = await db
          .update(applications)
          .set({ status: decision })
          .where(eq(applications.id, appId))
          .returning();

        let createdCollab = null;

        if (decision === 'Accepted') {
          // Ensure we don't duplicate collaboration for same application
          const existingCollab = await db
            .select()
            .from(collaborations)
            .where(eq(collaborations.applicationId, appId))
            .limit(1);

          if (existingCollab.length === 0) {
            const ratePct = await getActiveCommissionRatePct();
            const split = calculateServerCommissionSplit(appRow.proposedFeeInr, ratePct);

            const timeline = [
              {
                status: 'Applied',
                timestamp: appRow.createdAt.toISOString(),
                note: `Creator applied with ₹${appRow.proposedFeeInr.toLocaleString('en-IN')} fee`,
              },
              {
                status: 'Accepted',
                timestamp: new Date().toISOString(),
                note: 'Brand accepted creator proposal',
              },
              {
                status: 'Funding Pending',
                timestamp: new Date().toISOString(),
                note: `Awaiting brand campaign funding (Agreed: ₹${split.agreedAmountInr.toLocaleString('en-IN')} | 5% Commission: ₹${split.platformCommissionInr.toLocaleString('en-IN')} | 95% Creator Payout: ₹${split.creatorPayoutInr.toLocaleString('en-IN')})`,
              },
            ];

            const [insertedCollab] = await db
              .insert(collaborations)
              .values({
                campaignId: camp.id,
                brandUserId: camp.brandUserId,
                creatorUserId: appRow.creatorUserId,
                applicationId: appRow.id,
                agreedAmountInr: split.agreedAmountInr,
                commissionRatePct: split.commissionRatePct,
                platformCommissionInr: split.platformCommissionInr,
                creatorPayoutInr: split.creatorPayoutInr,
                gatewayFeeDisclosedInr: split.gatewayFeeDisclosedInr,
                gstDisclosedInr: split.gstDisclosedInr,
                deliverablesSummary: camp.deliverablesSpec,
                deadline: camp.submissionDeadline,
                status: 'Funding Pending',
                paymentStatus: 'UNFUNDED',
                timelineJson: JSON.stringify(timeline),
              })
              .returning();

            createdCollab = insertedCollab;

            // Create collaboration conversation automatically
            await db.insert(conversations).values({
              collaborationId: insertedCollab.id,
              brandUserId: camp.brandUserId,
              creatorUserId: appRow.creatorUserId,
              subject: `${camp.title} — Collaboration Chat`,
            });
          } else {
            createdCollab = existingCollab[0];
          }
        }

        await db.insert(notifications).values({
          userId: appRow.creatorUserId,
          type: `APPLICATION_${decision.toUpperCase()}`,
          title: `Application ${decision}: ${camp.title}`,
          message:
            decision === 'Accepted'
              ? `Congratulations! Your ₹${appRow.proposedFeeInr.toLocaleString('en-IN')} collaboration was accepted. Awaiting brand funding.`
              : `Your application status for "${camp.title}" has been updated to ${decision}.`,
        });

        res.json({ application: updatedApp, collaboration: createdCollab });
      } catch (error) {
        console.error('Application decision error:', error);
        res.status(500).json({ error: 'Could not update application status.' });
      }
    },
  );

  // ============================================================================
  // 4. WORKSPACE DATA (CREATOR & BRAND PORTALS)
  // ============================================================================
  app.get('/api/workspace/data', requireAuth, async (req: AuthRequest, res) => {
    try {
      const authUser = req.authUser!;
      const ratePct = await getActiveCommissionRatePct();

      const allCampaigns = await db.select().from(campaigns).orderBy(desc(campaigns.createdAt));
      const allCreators = await db.select().from(creatorProfiles);
      const allBrands = await db.select().from(brandProfiles);

      const creatorByUserId = new Map(allCreators.map((c) => [c.userId, c]));
      const brandByUserId = new Map(allBrands.map((b) => [b.userId, b]));
      const campById = new Map(allCampaigns.map((c) => [c.id, c]));

      const allApplications = await db
        .select()
        .from(applications)
        .orderBy(desc(applications.createdAt));

      const allCollaborations = await db
        .select()
        .from(collaborations)
        .orderBy(desc(collaborations.createdAt));

      const allDeliverables = await db
        .select()
        .from(deliverables)
        .orderBy(desc(deliverables.submittedAt));

      const allPayments = await db.select().from(payments).orderBy(desc(payments.createdAt));
      const allPayouts = await db.select().from(payouts).orderBy(desc(payouts.createdAt));
      const allRefunds = await db.select().from(refunds).orderBy(desc(refunds.createdAt));
      const allReviews = await db.select().from(reviews).orderBy(desc(reviews.createdAt));

      const userConvs = await db
        .select()
        .from(conversations)
        .where(
          authUser.role === 'ADMIN'
            ? undefined
            : or(
                eq(conversations.brandUserId, authUser.id),
                eq(conversations.creatorUserId, authUser.id),
              ),
        )
        .orderBy(desc(conversations.updatedAt));

      const allMessages = await db.select().from(messages).orderBy(messages.createdAt);

      const enrichedApplications = allApplications.map((a) => {
        const camp = campById.get(a.campaignId);
        const creator = creatorByUserId.get(a.creatorUserId);
        const brand = camp ? brandByUserId.get(camp.brandUserId) : undefined;
        const split = calculateServerCommissionSplit(a.proposedFeeInr, ratePct);
        return {
          ...a,
          campaignTitle: camp?.title ?? 'Campaign',
          campaignCity: camp?.city ?? 'Pune',
          brandUserId: camp?.brandUserId ?? 0,
          brandName: brand?.businessName ?? 'Maharashtra Brand',
          creatorName: creator?.fullName ?? 'Creator',
          creatorCity: creator?.city ?? 'Pune',
          creatorFollowers: creator?.followersCount ?? 0,
          creatorCategory: creator?.category ?? 'Lifestyle',
          creatorVerified: creator?.verificationStatus === 'VERIFIED',
          commissionSplit: split,
        };
      });

      const enrichedCollaborations = allCollaborations.map((col) => {
        const camp = campById.get(col.campaignId);
        const creator = creatorByUserId.get(col.creatorUserId);
        const brand = brandByUserId.get(col.brandUserId);
        const colDeliverables = allDeliverables.filter((d) => d.collaborationId === col.id);
        const colPayments = allPayments.filter((p) => p.collaborationId === col.id);
        const colPayouts = allPayouts.filter((p) => p.collaborationId === col.id);
        return {
          ...col,
          campaignTitle: camp?.title ?? 'Campaign',
          campaignCity: camp?.city ?? 'Maharashtra',
          campaignPlatform: camp?.platform ?? 'Instagram',
          brandName: brand?.businessName ?? 'Brand',
          creatorName: creator?.fullName ?? 'Creator',
          creatorHandle: creator?.instagramUsername ?? '',
          deliverables: colDeliverables,
          payments: colPayments,
          payouts: colPayouts,
        };
      });

      const enrichedConversations = userConvs.map((c) => {
        const brand = brandByUserId.get(c.brandUserId);
        const creator = creatorByUserId.get(c.creatorUserId);
        const msgs = allMessages.filter((m) => m.conversationId === c.id);
        const unreadCount = msgs.filter(
          (m) => !m.isRead && m.senderUserId !== authUser.id,
        ).length;
        return {
          ...c,
          brandName: brand?.businessName ?? 'Brand',
          creatorName: creator?.fullName ?? 'Creator',
          messages: msgs,
          unreadCount,
        };
      });

      res.json({
        commissionRatePct: ratePct,
        applications: enrichedApplications,
        collaborations: enrichedCollaborations,
        payments: allPayments,
        payouts: allPayouts,
        refunds: allRefunds,
        reviews: allReviews,
        conversations: enrichedConversations,
      });
    } catch (error) {
      console.error('Failed to load workspace data:', error);
      res.status(500).json({ error: 'Unable to load workspace records.' });
    }
  });

  // ============================================================================
  // 5. PAYMENT CHECKOUT, VERIFIED WEBHOOK, DELIVERABLES & 5% COMMISSION LEDGER
  // ============================================================================
  // Step 1: Brand creates a test-mode payment order with server-generated signature token
  app.post(
    '/api/payments/create-order',
    requireAuth,
    requireRole(['BRAND', 'ADMIN']),
    async (req: AuthRequest, res) => {
      try {
        const authUser = req.authUser!;
        const { collaborationId, paymentMethod } = req.body;
        const collabId = Number(collaborationId);

        const [collab] = await db
          .select()
          .from(collaborations)
          .where(eq(collaborations.id, collabId))
          .limit(1);

        if (!collab) {
          res.status(404).json({ error: 'Collaboration not found.' });
          return;
        }
        if (collab.brandUserId !== authUser.id && authUser.role !== 'ADMIN') {
          res.status(403).json({ error: 'Only the brand owner can fund this collaboration.' });
          return;
        }
        if (collab.paymentStatus === 'FUNDED' || collab.paymentStatus === 'SETTLED') {
          res.status(409).json({
            error: 'Duplicate Funding Prevented: Collaboration is already funded.',
          });
          return;
        }

        const ratePct = Number.parseFloat(String(collab.commissionRatePct)) || 5.0;
        const split = calculateServerCommissionSplit(collab.agreedAmountInr, ratePct);
        const orderId = `order_ac_${collab.id}_${Date.now()}`;
        const idempotencyKey = `idem_fund_collab_${collab.id}`;
        const receiptNumber = `AC-RCPT-2026-${String(collab.id).padStart(4, '0')}`;

        // Pre-compute HMAC signature for the test-mode webhook payload
        const providerPaymentId = `pay_rzp_test_${collab.id}_${Date.now().toString().slice(-6)}`;
        const signaturePayload = `${orderId}|${providerPaymentId}|${split.totalBrandChargeInr}`;
        const expectedSignature = crypto
          .createHmac('sha256', WEBHOOK_SECRET)
          .update(signaturePayload)
          .digest('hex');

        res.json({
          orderId,
          providerPaymentId,
          idempotencyKey,
          receiptNumber,
          paymentMethod: String(paymentMethod || 'UPI (Razorpay Test Mode)'),
          breakdown: split,
          webhookSignature: expectedSignature,
        });
      } catch (error) {
        console.error('Order creation failed:', error);
        res.status(500).json({ error: 'Unable to initialize test payment order.' });
      }
    },
  );

  // Step 2: Verified Server-Side Payment Webhook (validates HMAC signature & idempotency key)
  app.post('/api/payments/webhook', requireAuth, async (req: AuthRequest, res) => {
    try {
      const {
        collaborationId,
        orderId,
        providerPaymentId,
        idempotencyKey,
        paymentMethod,
        webhookSignature,
        simulateFailure,
      } = req.body;

      const collabId = Number(collaborationId);
      const [collab] = await db
        .select()
        .from(collaborations)
        .where(eq(collaborations.id, collabId))
        .limit(1);

      if (!collab) {
        res.status(404).json({ error: 'Collaboration record not found.' });
        return;
      }

      const ratePct = Number.parseFloat(String(collab.commissionRatePct)) || 5.0;
      const split = calculateServerCommissionSplit(collab.agreedAmountInr, ratePct);

      if (simulateFailure) {
        const failedOrderId = `${orderId}_failed_${Date.now()}`;
        const [failedPayment] = await db
          .insert(payments)
          .values({
            collaborationId: collab.id,
            brandUserId: collab.brandUserId,
            orderId: failedOrderId,
            paymentProviderId: providerPaymentId || 'pay_failed',
            idempotencyKey: `idem_fail_${Date.now()}`,
            agreedAmountInr: split.agreedAmountInr,
            gatewayFeeInr: split.gatewayFeeDisclosedInr,
            gstInr: split.gstDisclosedInr,
            totalChargedInr: split.totalBrandChargeInr,
            paymentMethod: String(paymentMethod || 'UPI (Test Mode)'),
            status: 'FAILED',
            webhookSignatureVerified: false,
            receiptNumber: `AC-FAIL-${collab.id}`,
          })
          .returning();

        res.status(400).json({
          error:
            'Payment failed in test mode. Pending or failed payments are never counted as earned commission.',
          payment: failedPayment,
        });
        return;
      }

      // Verify webhook HMAC signature server-side
      const signaturePayload = `${orderId}|${providerPaymentId}|${split.totalBrandChargeInr}`;
      const expectedSignature = crypto
        .createHmac('sha256', WEBHOOK_SECRET)
        .update(signaturePayload)
        .digest('hex');

      if (webhookSignature !== expectedSignature) {
        res.status(401).json({
          error: 'Webhook Signature Verification Failed: Invalid HMAC-SHA256 signature.',
        });
        return;
      }

      // Idempotency guard: prevent duplicate funding records
      const existingPayment = await db
        .select()
        .from(payments)
        .where(
          and(eq(payments.collaborationId, collab.id), eq(payments.status, 'FUNDED')),
        )
        .limit(1);

      if (existingPayment.length > 0) {
        res.status(409).json({
          error: 'Idempotency Check: Campaign funding has already been confirmed for this collaboration.',
          payment: existingPayment[0],
        });
        return;
      }

      const receiptNumber = `AC-RCPT-2026-${String(collab.id).padStart(4, '0')}`;
      const [fundedPayment] = await db
        .insert(payments)
        .values({
          collaborationId: collab.id,
          brandUserId: collab.brandUserId,
          orderId: String(orderId),
          paymentProviderId: String(providerPaymentId),
          idempotencyKey: String(idempotencyKey || `idem_fund_collab_${collab.id}`),
          agreedAmountInr: split.agreedAmountInr,
          gatewayFeeInr: split.gatewayFeeDisclosedInr,
          gstInr: split.gstDisclosedInr,
          totalChargedInr: split.totalBrandChargeInr,
          paymentMethod: String(paymentMethod || 'UPI (Razorpay Test Mode)'),
          status: 'FUNDED',
          webhookSignatureVerified: true,
          receiptNumber,
          paidAt: new Date(),
        })
        .returning();

      const currentTimeline = JSON.parse(collab.timelineJson || '[]');
      currentTimeline.push(
        {
          status: 'Funded',
          timestamp: new Date().toISOString(),
          note: `Server webhook verified funding (${receiptNumber}): ₹${split.agreedAmountInr.toLocaleString('en-IN')} collaboration amount + ₹${(split.gatewayFeeDisclosedInr + split.gstDisclosedInr).toLocaleString('en-IN')} gateway/GST.`,
        },
        {
          status: 'In Progress',
          timestamp: new Date().toISOString(),
          note: 'Creator notified to begin deliverable production.',
        },
      );

      const [updatedCollab] = await db
        .update(collaborations)
        .set({
          status: 'In Progress',
          paymentStatus: 'FUNDED',
          timelineJson: JSON.stringify(currentTimeline),
          updatedAt: new Date(),
        })
        .where(eq(collaborations.id, collab.id))
        .returning();

      await db.insert(notifications).values({
        userId: collab.creatorUserId,
        type: 'FUNDING_CONFIRMED',
        title: `Campaign Funding Confirmed (₹${split.agreedAmountInr.toLocaleString('en-IN')})`,
        message: `Brand funding is verified via webhook (${receiptNumber}). Your 95% creator share is ₹${split.creatorPayoutInr.toLocaleString('en-IN')}. You may now submit your content links.`,
      });

      res.json({
        payment: fundedPayment,
        collaboration: updatedCollab,
      });
    } catch (error) {
      console.error('Payment webhook verification error:', error);
      res.status(500).json({ error: 'Payment webhook processing failed.' });
    }
  });

  // Step 3: Creator submits video/reel deliverable link
  app.post('/api/collaborations/:id/deliverables', requireAuth, async (req: AuthRequest, res) => {
    try {
      const authUser = req.authUser!;
      const collabId = Number(req.params['id']);
      const { title, contentUrl, platform, notes } = req.body;

      const [collab] = await db
        .select()
        .from(collaborations)
        .where(eq(collaborations.id, collabId))
        .limit(1);

      if (!collab) {
        res.status(404).json({ error: 'Collaboration not found.' });
        return;
      }
      if (collab.creatorUserId !== authUser.id && authUser.role !== 'ADMIN') {
        res.status(403).json({ error: 'Only the assigned creator can submit deliverables.' });
        return;
      }
      if (collab.paymentStatus !== 'FUNDED' && collab.paymentStatus !== 'SETTLED') {
        res.status(400).json({
          error: 'Wait for brand campaign funding to be confirmed before submitting deliverables.',
        });
        return;
      }

      const safeUrl = validateSafeUrl(contentUrl || '');
      if (!safeUrl) {
        res.status(400).json({ error: 'Please provide a valid https:// link to your Reel or Video.' });
        return;
      }

      const [deliv] = await db
        .insert(deliverables)
        .values({
          collaborationId: collab.id,
          creatorUserId: collab.creatorUserId,
          title: String(title || 'Campaign Video Deliverable').trim(),
          contentUrl: safeUrl,
          platform: String(platform || 'Instagram'),
          notes: String(notes || '').trim(),
          status: 'SUBMITTED',
        })
        .returning();

      const timeline = JSON.parse(collab.timelineJson || '[]');
      timeline.push({
        status: 'Submitted',
        timestamp: new Date().toISOString(),
        note: `Creator submitted deliverable: ${safeUrl}`,
      });

      const [updatedCollab] = await db
        .update(collaborations)
        .set({
          contentLinks: safeUrl,
          approvalStatus: 'SUBMITTED',
          status: 'Submitted',
          timelineJson: JSON.stringify(timeline),
          updatedAt: new Date(),
        })
        .where(eq(collaborations.id, collab.id))
        .returning();

      await db.insert(notifications).values({
        userId: collab.brandUserId,
        type: 'CONTENT_SUBMITTED',
        title: 'Deliverable Submitted for Review',
        message: `Creator submitted "${deliv.title}". Review and approve to trigger the 95% creator payout and 5% commission settlement.`,
      });

      res.status(201).json({ deliverable: deliv, collaboration: updatedCollab });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unable to submit deliverable.';
      res.status(400).json({ error: msg });
    }
  });

  // Step 4: Brand requests revision OR approves deliverable (triggering 5% Commission Recognition + 95% Creator Payout)
  app.post(
    '/api/collaborations/:id/review',
    requireAuth,
    requireRole(['BRAND', 'ADMIN']),
    async (req: AuthRequest, res) => {
      try {
        const authUser = req.authUser!;
        const collabId = Number(req.params['id']);
        const { action, feedback } = req.body; // 'REVISION_REQUESTED' | 'APPROVED'

        const [collab] = await db
          .select()
          .from(collaborations)
          .where(eq(collaborations.id, collabId))
          .limit(1);

        if (!collab) {
          res.status(404).json({ error: 'Collaboration not found.' });
          return;
        }
        if (collab.brandUserId !== authUser.id && authUser.role !== 'ADMIN') {
          res.status(403).json({ error: 'Only the brand owner can review deliverables.' });
          return;
        }

        const timeline = JSON.parse(collab.timelineJson || '[]');

        if (action === 'REVISION_REQUESTED') {
          await db
            .update(deliverables)
            .set({
              status: 'REVISION_REQUESTED',
              brandFeedback: String(feedback || 'Please adjust caption/hook as discussed.'),
              reviewedAt: new Date(),
            })
            .where(eq(deliverables.collaborationId, collab.id));

          timeline.push({
            status: 'Revision Requested',
            timestamp: new Date().toISOString(),
            note: `Brand requested revision: ${feedback || 'See feedback notes.'}`,
          });

          const [updatedCollab] = await db
            .update(collaborations)
            .set({
              approvalStatus: 'REVISION_REQUESTED',
              status: 'Revision Requested',
              timelineJson: JSON.stringify(timeline),
              updatedAt: new Date(),
            })
            .where(eq(collaborations.id, collab.id))
            .returning();

          await db.insert(notifications).values({
            userId: collab.creatorUserId,
            type: 'REVISION_REQUESTED',
            title: 'Revision Requested by Brand',
            message: String(feedback || 'Please review the brand notes and re-submit your link.'),
          });

          res.json({ collaboration: updatedCollab });
          return;
        }

        // ACTION === 'APPROVED': Settle 95% Creator Payout & Recognize 5% Platform Commission
        if (collab.paymentStatus === 'SETTLED') {
          res.status(409).json({
            error:
              'Duplicate Payout & Commission Prevention: This collaboration has already been settled.',
          });
          return;
        }

        const [fundedPayment] = await db
          .select()
          .from(payments)
          .where(
            and(eq(payments.collaborationId, collab.id), eq(payments.status, 'FUNDED')),
          )
          .limit(1);

        if (!fundedPayment) {
          res.status(400).json({
            error: 'Cannot settle payout because campaign funding has not been confirmed.',
          });
          return;
        }

        const ratePct = Number.parseFloat(String(collab.commissionRatePct)) || 5.0;
        const split = calculateServerCommissionSplit(collab.agreedAmountInr, ratePct);

        const payoutIdempotencyKey = `idem_payout_collab_${collab.id}`;
        const ledgerIdempotencyKey = `idem_ledger_collab_${collab.id}_recognized`;

        // Prevent duplicate ledger or payout entries via idempotency check
        const existingPayout = await db
          .select()
          .from(payouts)
          .where(eq(payouts.idempotencyKey, payoutIdempotencyKey))
          .limit(1);

        if (existingPayout.length > 0) {
          res.status(409).json({ error: 'Payout already settled for this collaboration.' });
          return;
        }

        const settlementRef = `UTR-MH-SETTLE-${collab.id}-${Date.now().toString().slice(-6)}`;

        const [createdPayout] = await db
          .insert(payouts)
          .values({
            collaborationId: collab.id,
            creatorUserId: collab.creatorUserId,
            paymentId: fundedPayment.id,
            idempotencyKey: payoutIdempotencyKey,
            agreedAmountInr: split.agreedAmountInr,
            commissionRatePct: split.commissionRatePct,
            commissionDeductedInr: split.platformCommissionInr,
            netPayoutInr: split.creatorPayoutInr,
            settlementReference: settlementRef,
            status: 'SETTLED',
            settledAt: new Date(),
          })
          .returning();

        const [ledgerRecord] = await db
          .insert(commissionLedger)
          .values({
            collaborationId: collab.id,
            paymentId: fundedPayment.id,
            payoutId: createdPayout.id,
            entryType: 'COMMISSION_RECOGNIZED',
            agreedAmountInr: split.agreedAmountInr,
            commissionRatePct: split.commissionRatePct,
            commissionAmountInr: split.platformCommissionInr,
            creatorShareInr: split.creatorPayoutInr,
            idempotencyKey: ledgerIdempotencyKey,
            notes: `Recognized ${split.commissionRatePct}% platform commission (₹${split.platformCommissionInr}) and settled ${100 - ratePct}% creator payout (₹${split.creatorPayoutInr}) via ${settlementRef}.`,
          })
          .returning();

        await db
          .update(deliverables)
          .set({
            status: 'APPROVED',
            brandFeedback: String(feedback || 'Deliverables approved!'),
            reviewedAt: new Date(),
          })
          .where(eq(deliverables.collaborationId, collab.id));

        timeline.push(
          {
            status: 'Approved',
            timestamp: new Date().toISOString(),
            note: 'Brand approved deliverables.',
          },
          {
            status: 'Payout Processing',
            timestamp: new Date().toISOString(),
            note: `Server calculated ${split.commissionRatePct}% commission (₹${split.platformCommissionInr}) & initiated 95% creator payout (₹${split.creatorPayoutInr}).`,
          },
          {
            status: 'Completed',
            timestamp: new Date().toISOString(),
            note: `Payout settled (${settlementRef}). Immutable ledger entry #${ledgerRecord.id} recorded.`,
          },
        );

        const [settledCollab] = await db
          .update(collaborations)
          .set({
            approvalStatus: 'APPROVED',
            status: 'Completed',
            paymentStatus: 'SETTLED',
            timelineJson: JSON.stringify(timeline),
            updatedAt: new Date(),
          })
          .where(eq(collaborations.id, collab.id))
          .returning();

        await db.insert(notifications).values({
          userId: collab.creatorUserId,
          type: 'PAYOUT_SETTLED',
          title: `Payout Settled: ₹${split.creatorPayoutInr.toLocaleString('en-IN')} (95% Creator Share)`,
          message: `Your deliverables were approved! Agreed: ₹${split.agreedAmountInr.toLocaleString('en-IN')} | Platform Commission (${split.commissionRatePct}%): ₹${split.platformCommissionInr.toLocaleString('en-IN')} | Net Settled (${settlementRef}): ₹${split.creatorPayoutInr.toLocaleString('en-IN')}.`,
        });

        res.json({
          collaboration: settledCollab,
          payout: createdPayout,
          commissionLedgerEntry: ledgerRecord,
        });
      } catch (error) {
        console.error('Deliverable approval & settlement failed:', error);
        res.status(500).json({ error: 'Failed to settle collaboration payout.' });
      }
    },
  );

  // Step 5: Refund & Cancellation with Automatic Commission Reversal / Adjustment
  app.post('/api/collaborations/:id/refund', requireAuth, async (req: AuthRequest, res) => {
    try {
      const authUser = req.authUser!;
      const collabId = Number(req.params['id']);
      const { reason } = req.body;

      const [collab] = await db
        .select()
        .from(collaborations)
        .where(eq(collaborations.id, collabId))
        .limit(1);

      if (!collab) {
        res.status(404).json({ error: 'Collaboration not found.' });
        return;
      }

      const [paymentRow] = await db
        .select()
        .from(payments)
        .where(eq(payments.collaborationId, collab.id))
        .limit(1);

      if (!paymentRow) {
        res.status(400).json({ error: 'No payment exists to refund for this collaboration.' });
        return;
      }

      // Check if commission was already recognized; if so, create an immutable reversal entry
      const existingLedger = await db
        .select()
        .from(commissionLedger)
        .where(
          and(
            eq(commissionLedger.collaborationId, collab.id),
            eq(commissionLedger.entryType, 'COMMISSION_RECOGNIZED'),
          ),
        )
        .limit(1);

      const reversalAmount = existingLedger.length > 0 ? collab.platformCommissionInr : 0;

      const [refundRecord] = await db
        .insert(refunds)
        .values({
          collaborationId: collab.id,
          paymentId: paymentRow.id,
          requestedByUserId: authUser.id,
          amountInr: collab.agreedAmountInr,
          commissionReversedInr: reversalAmount,
          reason: String(reason || 'Campaign cancelled prior to completion.').trim(),
          status: 'PROCESSED',
          adminNote:
            reversalAmount > 0
              ? `Refund processed with ₹${reversalAmount} commission reversal in ledger.`
              : 'Refund processed prior to settlement (₹0 commission recognized).',
          processedAt: new Date(),
        })
        .returning();

      if (reversalAmount > 0) {
        const reversalIdemKey = `idem_ledger_collab_${collab.id}_reversal`;
        await db
          .insert(commissionLedger)
          .values({
            collaborationId: collab.id,
            paymentId: paymentRow.id,
            refundId: refundRecord.id,
            entryType: 'COMMISSION_REVERSAL',
            agreedAmountInr: collab.agreedAmountInr,
            commissionRatePct: collab.commissionRatePct,
            commissionAmountInr: -reversalAmount,
            creatorShareInr: 0,
            idempotencyKey: reversalIdemKey,
            notes: `Commission reversal (-₹${reversalAmount}) due to refund #${refundRecord.id}: ${refundRecord.reason}`,
          })
          .onConflictDoNothing();
      }

      await db
        .update(payments)
        .set({ status: 'REFUNDED' })
        .where(eq(payments.id, paymentRow.id));

      const timeline = JSON.parse(collab.timelineJson || '[]');
      timeline.push({
        status: 'Cancelled',
        timestamp: new Date().toISOString(),
        note: `Collaboration cancelled & refunded (₹${collab.agreedAmountInr.toLocaleString('en-IN')}). Commission adjustment recorded.`,
      });

      const [updatedCollab] = await db
        .update(collaborations)
        .set({
          status: 'Cancelled',
          paymentStatus: 'REFUNDED',
          timelineJson: JSON.stringify(timeline),
          updatedAt: new Date(),
        })
        .where(eq(collaborations.id, collab.id))
        .returning();

      res.json({ refund: refundRecord, collaboration: updatedCollab });
    } catch (error) {
      console.error('Refund error:', error);
      res.status(500).json({ error: 'Unable to process refund.' });
    }
  });

  // ============================================================================
  // 6. MESSAGING, REPORTING & BLOCKING
  // ============================================================================
  app.post('/api/conversations/:id/messages', requireAuth, async (req: AuthRequest, res) => {
    try {
      const authUser = req.authUser!;
      const convId = Number(req.params['id']);
      const { body, attachmentUrl, attachmentName } = req.body;

      const [conv] = await db
        .select()
        .from(conversations)
        .where(eq(conversations.id, convId))
        .limit(1);

      if (!conv) {
        res.status(404).json({ error: 'Conversation not found.' });
        return;
      }
      if (
        conv.brandUserId !== authUser.id &&
        conv.creatorUserId !== authUser.id &&
        authUser.role !== 'ADMIN'
      ) {
        res.status(403).json({ error: 'Access denied: You are not a participant in this chat.' });
        return;
      }
      if (conv.isBlocked) {
        res.status(403).json({ error: 'This conversation has been blocked by a participant.' });
        return;
      }

      if (!body || String(body).trim().length === 0) {
        res.status(400).json({ error: 'Message text cannot be empty.' });
        return;
      }

      const safeAttachment = validateSafeUrl(attachmentUrl || '');

      const [msg] = await db
        .insert(messages)
        .values({
          conversationId: conv.id,
          senderUserId: authUser.id,
          body: String(body).trim(),
          attachmentUrl: safeAttachment,
          attachmentName: String(attachmentName || '').trim(),
          isRead: false,
        })
        .returning();

      await db
        .update(conversations)
        .set({ updatedAt: new Date() })
        .where(eq(conversations.id, conv.id));

      res.status(201).json({ message: msg });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unable to send message.';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/conversations/:id/block', requireAuth, async (req: AuthRequest, res) => {
    try {
      const authUser = req.authUser!;
      const convId = Number(req.params['id']);
      const [conv] = await db
        .select()
        .from(conversations)
        .where(eq(conversations.id, convId))
        .limit(1);

      if (
        !conv ||
        (conv.brandUserId !== authUser.id &&
          conv.creatorUserId !== authUser.id &&
          authUser.role !== 'ADMIN')
      ) {
        res.status(403).json({ error: 'Not authorized to modify this conversation.' });
        return;
      }

      const nextBlocked = !conv.isBlocked;
      const [updated] = await db
        .update(conversations)
        .set({
          isBlocked: nextBlocked,
          blockedByUserId: nextBlocked ? authUser.id : null,
          updatedAt: new Date(),
        })
        .where(eq(conversations.id, convId))
        .returning();

      res.json({ conversation: updated });
    } catch (error) {
      console.error('Block toggle failed:', error);
      res.status(500).json({ error: 'Could not update conversation block status.' });
    }
  });

  // Post review or dispute report
  app.post('/api/reviews', requireAuth, async (req: AuthRequest, res) => {
    try {
      const authUser = req.authUser!;
      const { collaborationId, revieweeUserId, rating, comment } = req.body;
      const cleanRating = Math.min(5, Math.max(1, Math.round(Number(rating) || 5)));

      const [created] = await db
        .insert(reviews)
        .values({
          collaborationId: Number(collaborationId),
          reviewerUserId: authUser.id,
          revieweeUserId: Number(revieweeUserId),
          rating: cleanRating,
          comment: String(comment || 'Great collaboration experience.').trim(),
        })
        .returning();

      res.status(201).json({ review: created });
    } catch (error) {
      console.error('Review creation failed:', error);
      res.status(500).json({ error: 'Unable to submit review.' });
    }
  });

  app.post('/api/reports', requireAuth, async (req: AuthRequest, res) => {
    try {
      const authUser = req.authUser!;
      const { collaborationId, reportedUserId, reportType, reason, evidenceUrl } = req.body;
      const safeEvidence = validateSafeUrl(evidenceUrl || '');

      const [report] = await db
        .insert(reports)
        .values({
          collaborationId: collaborationId ? Number(collaborationId) : null,
          reporterUserId: authUser.id,
          reportedUserId: reportedUserId ? Number(reportedUserId) : null,
          reportType: reportType === 'USER_REPORT' ? 'USER_REPORT' : 'DISPUTE',
          reason: String(reason || '').trim(),
          evidenceUrl: safeEvidence,
          status: 'OPEN',
        })
        .returning();

      if (collaborationId) {
        await db
          .update(collaborations)
          .set({ status: 'Disputed', updatedAt: new Date() })
          .where(eq(collaborations.id, Number(collaborationId)));
      }

      res.status(201).json({ report });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unable to submit dispute report.';
      res.status(400).json({ error: msg });
    }
  });

  // ============================================================================
  // 7. ADMIN CONSOLE ROUTES (Server-Controlled Admin Authorization Only)
  // ============================================================================
  app.get(
    '/api/admin/overview',
    requireAuth,
    requireRole(['ADMIN']),
    async (_req: AuthRequest, res) => {
      try {
        const ratePct = await getActiveCommissionRatePct();
        const allUsers = await db.select().from(users).orderBy(desc(users.createdAt));
        const allCreators = await db.select().from(creatorProfiles);
        const allBrands = await db.select().from(brandProfiles);
        const allCampaigns = await db.select().from(campaigns).orderBy(desc(campaigns.createdAt));
        const allCollaborations = await db
          .select()
          .from(collaborations)
          .orderBy(desc(collaborations.createdAt));
        const allPayments = await db.select().from(payments).orderBy(desc(payments.createdAt));
        const allPayouts = await db.select().from(payouts).orderBy(desc(payouts.createdAt));
        const ledgerEntries = await db
          .select()
          .from(commissionLedger)
          .orderBy(desc(commissionLedger.createdAt));
        const allRefunds = await db.select().from(refunds).orderBy(desc(refunds.createdAt));
        const allReports = await db.select().from(reports).orderBy(desc(reports.createdAt));
        const logs = await db.select().from(adminLogs).orderBy(desc(adminLogs.createdAt));

        const fundedPayments = allPayments.filter((p) => p.status === 'FUNDED');
        const settledPayouts = allPayouts.filter((p) => p.status === 'SETTLED');

        const totalGrossFundingInr = fundedPayments.reduce((s, p) => s + p.agreedAmountInr, 0);
        const totalGatewayFeesInr = fundedPayments.reduce(
          (s, p) => s + p.gatewayFeeInr + p.gstInr,
          0,
        );
        const totalRecognizedCommissionInr = ledgerEntries.reduce(
          (s, l) => s + l.commissionAmountInr,
          0,
        );
        const totalSettledPayoutsInr = settledPayouts.reduce((s, p) => s + p.netPayoutInr, 0);
        const pendingSettlementsCount = allCollaborations.filter(
          (c) => c.paymentStatus === 'FUNDED' && c.status !== 'Completed',
        ).length;

        res.json({
          commissionRatePct: ratePct,
          metrics: {
            totalCreators: allCreators.length,
            totalBrands: allBrands.length,
            pendingCreatorVerifications: allCreators.filter(
              (c) => c.verificationStatus === 'PENDING',
            ).length,
            pendingBrandVerifications: allBrands.filter((b) => b.verificationStatus === 'PENDING')
              .length,
            totalCampaigns: allCampaigns.length,
            activeCampaigns: allCampaigns.filter((c) => c.status === 'ACTIVE').length,
            completedCollaborations: allCollaborations.filter((c) => c.status === 'Completed')
              .length,
            totalGrossFundingInr,
            totalRecognizedCommissionInr,
            totalSettledPayoutsInr,
            totalGatewayFeesInr,
            pendingSettlementsCount,
            totalRefundsCount: allRefunds.length,
            openDisputesCount: allReports.filter((r) => r.status !== 'RESOLVED').length,
          },
          users: allUsers,
          creators: allCreators,
          brands: allBrands,
          campaigns: allCampaigns,
          collaborations: allCollaborations,
          payments: allPayments,
          payouts: allPayouts,
          commissionLedger: ledgerEntries,
          refunds: allRefunds,
          reports: allReports,
          adminLogs: logs,
        });
      } catch (error) {
        console.error('Admin overview failed:', error);
        res.status(500).json({ error: 'Unable to load admin console.' });
      }
    },
  );

  // Admin: Verify or Reject Creator / Brand KYC
  app.post(
    '/api/admin/verify',
    requireAuth,
    requireRole(['ADMIN']),
    async (req: AuthRequest, res) => {
      try {
        const adminUser = req.authUser!;
        const { entityType, profileId, status, notes } = req.body; // entityType: 'CREATOR' | 'BRAND', status: 'VERIFIED' | 'REJECTED'

        if (!['VERIFIED', 'REJECTED', 'PENDING'].includes(status)) {
          res.status(400).json({ error: 'Invalid verification status.' });
          return;
        }

        if (entityType === 'CREATOR') {
          const [updated] = await db
            .update(creatorProfiles)
            .set({
              verificationStatus: status,
              verificationNotes: String(notes || `Marked ${status} by Admin.`),
            })
            .where(eq(creatorProfiles.id, Number(profileId)))
            .returning();

          await db.insert(adminLogs).values({
            adminUserId: adminUser.id,
            actionType: 'VERIFY_CREATOR',
            targetEntity: 'creator_profiles',
            targetId: Number(profileId),
            details: `Set creator "${updated.fullName}" verification to ${status}.`,
          });

          res.json({ updated });
          return;
        }

        const [updatedBrand] = await db
          .update(brandProfiles)
          .set({ verificationStatus: status })
          .where(eq(brandProfiles.id, Number(profileId)))
          .returning();

        await db.insert(adminLogs).values({
          adminUserId: adminUser.id,
          actionType: 'VERIFY_BRAND',
          targetEntity: 'brand_profiles',
          targetId: Number(profileId),
          details: `Set brand "${updatedBrand.businessName}" verification to ${status}.`,
        });

        res.json({ updated: updatedBrand });
      } catch (error) {
        console.error('Verification update failed:', error);
        res.status(500).json({ error: 'Unable to update verification status.' });
      }
    },
  );

  // Admin: Suspend or Reactivate User Account
  app.post(
    '/api/admin/users/:id/status',
    requireAuth,
    requireRole(['ADMIN']),
    async (req: AuthRequest, res) => {
      try {
        const adminUser = req.authUser!;
        const targetUserId = Number(req.params['id']);
        const { status } = req.body; // 'ACTIVE' | 'SUSPENDED'

        const [updated] = await db
          .update(users)
          .set({ status: status === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE', updatedAt: new Date() })
          .where(eq(users.id, targetUserId))
          .returning();

        await db.insert(adminLogs).values({
          adminUserId: adminUser.id,
          actionType: 'SUSPEND_USER',
          targetEntity: 'users',
          targetId: targetUserId,
          details: `Updated user ${updated.email} account status to ${updated.status}.`,
        });

        res.json({ user: updated });
      } catch (error) {
        console.error('User status update failed:', error);
        res.status(500).json({ error: 'Could not update user status.' });
      }
    },
  );

  // Admin: Moderate Campaign (Approve, Reject, Remove)
  app.post(
    '/api/admin/campaigns/:id/status',
    requireAuth,
    requireRole(['ADMIN']),
    async (req: AuthRequest, res) => {
      try {
        const adminUser = req.authUser!;
        const campId = Number(req.params['id']);
        const { status } = req.body; // 'ACTIVE' | 'REJECTED' | 'REMOVED'

        const [updated] = await db
          .update(campaigns)
          .set({ status })
          .where(eq(campaigns.id, campId))
          .returning();

        await db.insert(adminLogs).values({
          adminUserId: adminUser.id,
          actionType: 'MODERATE_CAMPAIGN',
          targetEntity: 'campaigns',
          targetId: campId,
          details: `Changed campaign "${updated.title}" status to ${status}.`,
        });

        res.json({ campaign: updated });
      } catch (error) {
        console.error('Campaign moderation failed:', error);
        res.status(500).json({ error: 'Could not update campaign status.' });
      }
    },
  );

  // Admin: Authorized, Audited Platform Commission Rate Change Workflow (Default 5.00%)
  app.post(
    '/api/admin/commission-rate',
    requireAuth,
    requireRole(['ADMIN']),
    async (req: AuthRequest, res) => {
      try {
        const adminUser = req.authUser!;
        const { newRatePct, confirmationCode, auditReason } = req.body;

        if (confirmationCode !== 'CONFIRM_COMMISSION_CHANGE') {
          res.status(400).json({
            error:
              'Authorized Confirmation Required: Please type CONFIRM_COMMISSION_CHANGE to authorize a platform commission update.',
          });
          return;
        }

        const parsedRate = Number.parseFloat(String(newRatePct));
        if (!Number.isFinite(parsedRate) || parsedRate < 1 || parsedRate > 25) {
          res.status(400).json({ error: 'Commission rate must be between 1.00% and 25.00%.' });
          return;
        }

        const formattedRate = parsedRate.toFixed(2);
        const previousRate = await getActiveCommissionRatePct();

        await db
          .update(platformSettings)
          .set({
            settingValue: formattedRate,
            updatedByAdminId: adminUser.id,
            updatedAt: new Date(),
          })
          .where(eq(platformSettings.settingKey, 'commission_rate_pct'));

        await db.insert(adminLogs).values({
          adminUserId: adminUser.id,
          actionType: 'COMMISSION_RATE_CHANGE',
          targetEntity: 'platform_settings',
          targetId: 1,
          details: `Audited commission rate change from ${previousRate.toFixed(2)}% to ${formattedRate}%. Reason: ${auditReason || 'Standard policy update'}`,
        });

        res.json({ commissionRatePct: parsedRate });
      } catch (error) {
        console.error('Commission rate change failed:', error);
        res.status(500).json({ error: 'Unable to update commission rate.' });
      }
    },
  );

  // Admin: Resolve Dispute
  app.post(
    '/api/admin/reports/:id/resolve',
    requireAuth,
    requireRole(['ADMIN']),
    async (req: AuthRequest, res) => {
      try {
        const adminUser = req.authUser!;
        const reportId = Number(req.params['id']);
        const { adminDecision } = req.body;

        const [updated] = await db
          .update(reports)
          .set({
            status: 'RESOLVED',
            adminDecision: String(adminDecision || 'Resolved after reviewing evidence.').trim(),
            resolvedByAdminId: adminUser.id,
            resolvedAt: new Date(),
          })
          .where(eq(reports.id, reportId))
          .returning();

        await db.insert(adminLogs).values({
          adminUserId: adminUser.id,
          actionType: 'RESOLVE_DISPUTE',
          targetEntity: 'reports',
          targetId: reportId,
          details: `Resolved dispute #${reportId}: ${updated.adminDecision}`,
        });

        res.json({ report: updated });
      } catch (error) {
        console.error('Dispute resolution failed:', error);
        res.status(500).json({ error: 'Unable to resolve dispute.' });
      }
    },
  );

  // Admin: Broadcast Announcement Notification
  app.post(
    '/api/admin/announcements',
    requireAuth,
    requireRole(['ADMIN']),
    async (req: AuthRequest, res) => {
      try {
        const adminUser = req.authUser!;
        const { targetAudience, title, message } = req.body; // 'ALL' | 'CREATOR' | 'BRAND'

        const allUsers = await db.select().from(users);
        const recipients = allUsers.filter(
          (u) => targetAudience === 'ALL' || u.role === targetAudience,
        );

        for (const recipient of recipients) {
          await db.insert(notifications).values({
            userId: recipient.id,
            type: 'PLATFORM_ANNOUNCEMENT',
            title: String(title || 'AaplaCreator Announcement').trim(),
            message: String(message || '').trim(),
            isRead: false,
            emailSent: true,
          });
        }

        await db.insert(adminLogs).values({
          adminUserId: adminUser.id,
          actionType: 'ANNOUNCEMENT',
          targetEntity: 'notifications',
          targetId: recipients.length,
          details: `Sent announcement "${title}" to ${recipients.length} ${targetAudience} accounts.`,
        });

        res.json({ sentCount: recipients.length });
      } catch (error) {
        console.error('Announcement broadcast failed:', error);
        res.status(500).json({ error: 'Unable to broadcast announcement.' });
      }
    },
  );

  // Vite middleware for development; static bundle for production
  if (process.env['NODE_ENV'] !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const PORT = 3000;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AaplaCreator full-stack server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
