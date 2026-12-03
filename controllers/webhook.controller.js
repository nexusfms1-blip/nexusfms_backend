const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');
const { pool } = require('../config/db');
const { createWorkOrderEntity } = require('../services/workOrder.service');
const { uploadMediaFile } = require('../services/cloudinary.service');
const { syncWorkOrderToAsana } = require('../services/asana.service');
// Resilient loader for work reference builder with standalone fallback
let buildWorkReference;
let extractReferenceFromText;
let addressesMatchForDedup;
try {
  const wr = require('../utils/workReference');
  buildWorkReference = wr.buildWorkReference;
  extractReferenceFromText = wr.extractReferenceFromText;
  addressesMatchForDedup = wr.addressesMatchForDedup;
} catch (e) {
  // Standalone fallback in case utils/workReference.js is not yet present on remote deployment
  const SECOND_LEVEL_LABELS = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'ltd', 'plc', 'me', 'sch', 'nhs', 'police', 'mod']);
  const extractSenderDomain = (email, fallbackName = '') => {
    if (!email || typeof email !== 'string') return fallbackName ? fallbackName.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 15) : '';
    const match = email.match(/@([A-Za-z0-9.-]+)/);
    if (!match) return '';
    const labels = match[1].toLowerCase().replace(/\.+$/, '').split('.').filter(Boolean);
    if (labels.length === 0) return '';
    if (labels.length === 1) return labels[0];
    labels.pop();
    if (labels.length > 1 && SECOND_LEVEL_LABELS.has(labels[labels.length - 1])) labels.pop();
    const extracted = labels[labels.length - 1] || '';
    const genericDomains = new Set(['gmail', 'googlemail', 'yahoo', 'hotmail', 'outlook', 'live', 'icloud', 'aol']);
    if (genericDomains.has(extracted) && fallbackName) {
      const cleanName = fallbackName.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 15);
      if (cleanName) return cleanName;
    }
    return extracted;
  };
  const extractPostcodeOutward = (address) => {
    if (!address || typeof address !== 'string') return '';
    const fullPostcodeRegex = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/gi;
    let lastMatch = null, m;
    while ((m = fullPostcodeRegex.exec(address)) !== null) lastMatch = m;
    if (lastMatch) return lastMatch[1].toUpperCase();
    const outwardRegex = /\b([A-Z]{1,2}\d[A-Z\d]?)\b/gi;
    const matches = [...address.matchAll(outwardRegex)];
    return matches.length > 0 ? matches[matches.length - 1][1].toUpperCase() : '';
  };
  const summariseJob = (text, maxWords = 4) => {
    if (!text || typeof text !== 'string') return '';
    return text.replace(/[\r\n\t]+/g, ' ').replace(/[^\w\s'&-]/g, ' ').split(/\s+/).filter(w => w && w !== '-').slice(0, maxWords).join(' ').trim();
  };
  extractReferenceFromText = (text) => {
    if (!text || typeof text !== 'string') return '';
    const directMatch = text.match(/\b((?:WO|REF|JOB)[-_]\d{3,10})\b/i);
    if (directMatch) return directMatch[1].trim().toUpperCase();
    const lines = text.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      const lineMatch = line.match(/^(?:ref(?:erence)?|works?\s*orders?|wo|job(?:\s*ref(?:erence)?)?)\s*(?:no\.?|num(?:ber)?|#)?\s*[:=-]\s*([A-Za-z0-9_-]{2,25})$/i);
      if (lineMatch && !/^(no|num|number|date|for|the|details)$/i.test(lineMatch[1])) return lineMatch[1].trim();
    }
    const labelMatch = text.match(/\b(?:works?\s*orders?|job|wo)?\s*(?:ref(?:erence)?|wo|job)\s*(?:no\.?|num(?:ber)?|#)?[\s:=#-]+([A-Za-z0-9_-]{2,25})\b/i);
    if (labelMatch && !/^(no|num|number|for|is|to|the|of|in|at|and|a|an|date|details)$/i.test(labelMatch[1])) return labelMatch[1].trim();
    const fallbackDirect = text.match(/\b((?:WO|REF|JOB)\d{3,10})\b/i);
    if (fallbackDirect) return fallbackDirect[1].trim().toUpperCase();
    return '';
  };
  buildWorkReference = ({ reference, senderEmail, address, issue, managerName, defaultJobNumber, description, subject } = {}) => {
    let ref = (reference || '').toString().trim();
    if (/^(no|num|number|null|undefined|none)$/i.test(ref)) ref = '';
    if (!ref && description) ref = extractReferenceFromText(description);
    if (!ref && subject) ref = extractReferenceFromText(subject);
    if (!ref && issue) ref = extractReferenceFromText(issue);
    if (!ref && defaultJobNumber) ref = defaultJobNumber.toString().trim();
    const domain = extractSenderDomain(senderEmail, managerName);
    const postcode = extractPostcodeOutward(address);
    let issueText = (issue || '').toString();
    if (managerName && typeof managerName === 'string') {
      const escaped = managerName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (escaped) issueText = issueText.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), ' ');
    }
    if (ref && ref.length >= 3) {
      const escapedRef = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      issueText = issueText.replace(new RegExp(`\\b${escapedRef}\\b`, 'gi'), ' ');
    }
    issueText = issueText.replace(/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi, ' ').replace(/^works?\s+orders?\s*[-:]?\s*/i, '').replace(/^maintenance\s+request\s*[-:]?\s*/i, '').replace(/^job\s+request\s*[-:]?\s*/i, '').replace(/^\s*[-:/|]+\s*/, '').trim();
    let words = summariseJob(issueText, 4);
    if (!words || words.length < 2) words = 'Maintenance Request';
    let head = '';
    if (ref && domain) head = `${ref} / ${domain}`;
    else if (ref) head = ref;
    else if (domain) head = domain;
    else if (defaultJobNumber) head = defaultJobNumber.toString().trim();
    const result = [head, postcode, words].filter(Boolean).join(' - ');
    return result.slice(0, 255);
  };
}

// Strict allowed MIME types for initial customer evidence attachments (P0-Attachments)
const ALLOWED_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf',
];
const MAX_FILE_SIZE = 15 * 1024 * 1024; // 15MB per file

/**
 * @desc    Receive external webhook from n8n to create a Quote (Work Order) from email
 * @route   POST /api/v1/webhooks/quotes
 * @access  Private (Protected by x-api-key matching WEBHOOK_SECRET_KEY)
 */
const handleIncomingEmailQuote = async (req, res) => {
  const stagedFilesToCleanup = [];
  // P0-2: Track every Cloudinary public_id uploaded during this request.
  // If the DB transaction is later rolled back, these are deleted from Cloudinary.
  const uploadedCloudinaryPublicIds = [];

  try {
    const {
      reference_id,
      subject,
      title,
      resident_name,
      contact_phone,
      contact_email,
      property_address,
      description,
      priority,
      original_sender_email,
      manager_name,
      manager_email,
      attachments,
    } = req.body;

    // 1. Mandatory Fields Validation (P0-2 & P0-10)
    const normalizedTitle = (title || subject || description || 'Maintenance Request').trim().slice(0, 150);
    let normalizedResName = (resident_name || '').trim();
    let normalizedPhone = (contact_phone || '').trim();
    let normalizedAddress = (property_address || '').trim();
    const normalizedDesc = (description || '').trim();
    const normalizedSenderEmail = (original_sender_email || '').trim();
    const rawRefId = (reference_id || '').trim();

    if (!rawRefId) {
      return res.status(400).json({
        success: false,
        message: 'Validation Error: reference_id (InternetMessageId) is required.',
      });
    }

    // Normalized canonical RFC 5322 Message-ID (max 255 chars)
    const normalizedRefId = rawRefId.slice(0, 255);

    // Strict Safety Gate: Reject accounting/financial documents (Remittance Advices, Statements, Receipts)
    const financialDocPatterns = [
      /\bremittance(\s*advice)?\b/i,
      /\blandlord\s*statement\b/i,
      /\brent\s*statement\b/i,
      /\bstatement\s*of\s*account\b/i,
      /\bpayment\s*(received|confirmation|receipt|advice|processed)\b/i,
      /\bproof\s*of\s*payment\b/i,
      /\bbacs\s*(payment|transfer)\b/i,
      /\bcredit\s*note\b/i,
      /\baccount\s*statement\b/i,
      /\bmonthly\s*statement\b/i
    ];
    const isFinancialEmail = financialDocPatterns.some(p => p.test(normalizedTitle) || p.test(normalizedDesc) || p.test(subject || ''));
    if (isFinancialEmail) {
      console.warn(`[Webhook Quotes] 🛑 Rejected non-work-order financial email: "${normalizedTitle}" from ${normalizedSenderEmail}`);
      return res.status(422).json({
        success: false,
        message: 'Rejected: Email is an accounting/remittance/statement document, not a maintenance fault work order.',
      });
    }

    // Strict Safety Gate: Reject chase-up / complaint / status inquiries on existing works (P0 Client Specification)
    const complaintPatterns = [
      /\boutstanding\s*works?\b/i,
      /\bdelayed\s*appointments?\b/i,
      /\bmissed\s*appointments?\b/i,
      /\bno\s*one\s*(attended|showed\s*up|turned\s*up)\b/i,
      /\bchasing\s*(an?\s*)?(update|appointment|works?|job)\b/i,
      /\b(has\s*made\s*a\s*complaint|making\s*a\s*complaint|formal\s*complaint)\b/i,
      /\bupdate\s*on\s*(the\s*)?(appointment|progress|attendance)\b/i,
      /\bstatus\s*update\s*on\s*existing\b/i
    ];
    const isComplaintEmail = complaintPatterns.some(p => p.test(normalizedTitle) || p.test(normalizedDesc) || p.test(subject || ''));
    if (isComplaintEmail) {
      console.warn(`[Webhook Quotes] 🛑 Rejected chase-up/complaint email on existing works: "${normalizedTitle}" from ${normalizedSenderEmail}`);
      return res.status(422).json({
        success: false,
        message: 'Rejected: Email is an existing job complaint or chase-up follow-up, not a new work order.',
      });
    }

    // Tightened Safety Gate: Reject newsletters, marketing, auto-replies, and payment/invoice notices
    const nonWorkOrderNoticePatterns = [
      /\b(newsletter|unsubscribe|view\s+in\s+browser|marketing\s+update|promotional\s+offer)\b/i,
      /\b(out\s+of\s+office|automatic\s+reply|auto-?reply|delivery\s+status\s+notification|undeliverable)\b/i,
      /\b(invoice\s+(attached|enclosed|due|overdue|reminder)|direct\s+debit|payment\s+notice|overpayment)\b/i
    ];
    const isNonWorkOrderNotice = nonWorkOrderNoticePatterns.some(p => p.test(normalizedTitle) || p.test(normalizedDesc) || p.test(subject || ''));
    if (isNonWorkOrderNotice) {
      console.warn(`[Webhook Quotes] 🛑 Rejected non-work-order notice/newsletter/auto-reply: "${normalizedTitle}" from ${normalizedSenderEmail}`);
      return res.status(422).json({
        success: false,
        message: 'Rejected: Email is a newsletter, auto-reply, or payment/invoice notice, not a maintenance work order.',
      });
    }

    if (!normalizedTitle) {
      return res.status(400).json({
        success: false,
        message: 'Validation Error: title (or subject) is required.',
      });
    }
    // Fallbacks for optional tenant contact info if not provided in initial agent work order
    if (!normalizedResName) {
      normalizedResName = 'Resident (Awaiting Details)';
    }
    if (!normalizedPhone) {
      normalizedPhone = '07000 000000';
    }
    if (!normalizedAddress) {
      return res.status(400).json({
        success: false,
        message: 'Validation Error: property_address is required.',
      });
    }
    if (!normalizedDesc) {
      return res.status(400).json({
        success: false,
        message: 'Validation Error: description is required. Empty or missing issue description is rejected.',
      });
    }
    if (!normalizedSenderEmail) {
      return res.status(400).json({
        success: false,
        message: 'Validation Error: original_sender_email is required.',
      });
    }

    // 2. Idempotency Check (P0-6): Check if this email was already ingested
    const [existingWo] = await pool.query(
      'SELECT id, job_number FROM work_orders WHERE external_reference_id = ? LIMIT 1',
      [normalizedRefId]
    );

    if (existingWo.length > 0) {
      return res.status(200).json({
        success: true,
        duplicated: true,
        workOrderId: existingWo[0].id,
        jobNumber: existingWo[0].job_number,
        message: 'Duplicate webhook. Work order already exists for this email reference.',
      });
    }

    // 2b. 30-Day Property Address Duplicate Check (env ADDRESS_DEDUP_DAYS, default 30)
    // If a work order was already created for this property within the window, skip creation
    // and return skipped:true so n8n leaves the email UNREAD for manual processing.
    const dedupDays = Math.max(1, parseInt(process.env.ADDRESS_DEDUP_DAYS || '30', 10) || 30);
    const [recentPropertyJobs] = await pool.query(
      `SELECT id, job_number, property_address
       FROM work_orders
       WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         AND (pipeline_stage IS NULL OR pipeline_stage != 'Cancelled')
         AND property_address IS NOT NULL`,
      [dedupDays]
    );
    const matchFn = typeof addressesMatchForDedup === 'function'
      ? addressesMatchForDedup
      : (a, b) => String(a || '').toLowerCase().replace(/[^a-z0-9]/g, '') === String(b || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const recentMatch = recentPropertyJobs.find((row) => matchFn(normalizedAddress, row.property_address));
    if (recentMatch) {
      console.log(`[Webhook Quotes] ⏭ Skipped recent-property email (${dedupDays}d window): matches Job #${recentMatch.job_number} at "${recentMatch.property_address}"`);
      // Flag for office manual review via non-blocking in-app notification
      (async () => {
        try {
          const notificationService = require('../services/notification.service');
          const [admins] = await pool.query("SELECT id FROM users WHERE role IN ('OFFICE_ADMIN', 'OFFICE_TEAM')");
          for (const admin of admins) {
            await notificationService.createNotification({
              recipientUserId: admin.id,
              recipientRole: 'OFFICE_ADMIN',
              type: 'DUPLICATE_EMAIL_UNREAD',
              title: `Duplicate Property Email Left Unread (#${recentMatch.job_number})`,
              message: `Inbound email for "${normalizedAddress}" matched existing work order #${recentMatch.job_number} within ${dedupDays} days and was left UNREAD for manual processing.`,
              relatedEntityType: 'work_orders',
              relatedEntityId: recentMatch.id,
              actionUrl: '/admin/pipeline',
              channels: ['IN_APP'],
              skipWebhook: true,
            }).catch(() => {});
          }
        } catch {}
      })();
      return res.status(200).json({
        success: true,
        skipped: true,
        reason: 'ADDRESS_RECENT_WORK_ORDER',
        existingWorkOrderId: recentMatch.id,
        existingJobNumber: recentMatch.job_number,
        message: `Skipped: Work order #${recentMatch.job_number} already exists for this property within the last ${dedupDays} days. Left unread for manual processing.`,
      });
    }

    // 3. Process & Stage Attachments (P0-1, P0-7: Done BEFORE DB commit)
    const processedAttachments = [];
    if (Array.isArray(attachments) && attachments.length > 0) {
      const uploadDir = path.join(__dirname, '..', 'uploads');
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }

      for (let i = 0; i < attachments.length; i++) {
        const att = attachments[i];
        if (!att) continue;

        // Path Traversal Prevention (P1-11): Sanitize file name strictly
        const rawFileName = att.file_name || `attachment_${Date.now()}_${i}.bin`;
        const baseName = path.basename(rawFileName).replace(/[^a-zA-Z0-9._-]/g, '_');
        const uniqueFileName = `email_${Date.now()}_${i}_${baseName}`;
        const localFilePath = path.join(uploadDir, uniqueFileName);

        try {
          let fileSizeBytes = 0;
          let contentType = (att.mime_type || '').toLowerCase().trim();

          if (att.file_url) {
            // Fetch from URL (e.g. Graph API temporary media URL)
            const fileResp = await fetch(att.file_url);
            if (!fileResp.ok) {
              throw new Error(`Failed to download attachment '${baseName}': HTTP ${fileResp.status}`);
            }

            const headerContentType = fileResp.headers.get('content-type');
            if (headerContentType) {
              contentType = headerContentType.split(';')[0].trim().toLowerCase();
            }

            const fileStream = fs.createWriteStream(localFilePath);
            const readableWebStream = Readable.fromWeb(fileResp.body);
            await pipeline(readableWebStream, fileStream);
          } else if (att.base64_data) {
            // Decoded from base64 binary buffer
            const buffer = Buffer.from(att.base64_data, 'base64');
            fs.writeFileSync(localFilePath, buffer);
          } else {
            throw new Error(`Attachment '${baseName}' has no file_url or base64_data.`);
          }

          stagedFilesToCleanup.push(localFilePath);
          const stats = fs.statSync(localFilePath);
          fileSizeBytes = stats.size;

          // Validate file size (15MB cap)
          if (fileSizeBytes > MAX_FILE_SIZE) {
            throw new Error(`Attachment '${baseName}' exceeds maximum size of 15MB (${fileSizeBytes} bytes).`);
          }

          // Validate MIME type against whitelist
          if (!ALLOWED_MIME_TYPES.includes(contentType)) {
            // If contentType was generic octet-stream, infer from extension
            const ext = path.extname(baseName).toLowerCase();
            if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
            else if (ext === '.png') contentType = 'image/png';
            else if (ext === '.webp') contentType = 'image/webp';
            else if (ext === '.gif') contentType = 'image/gif';
            else if (ext === '.pdf') contentType = 'application/pdf';
            else {
              throw new Error(`Attachment '${baseName}' has unsupported MIME type: ${contentType}`);
            }
          }

          // Upload to Cloudinary (with automatic fallback to local disk)
          const multerShim = {
            path: localFilePath,
            filename: uniqueFileName,
            originalname: baseName,
            mimetype: contentType,
            size: fileSizeBytes,
          };

          const uploadResult = await uploadMediaFile(multerShim, 'customer_media');
          const finalUrl = uploadResult?.url || `/uploads/${uniqueFileName}`;
          // P0-2: Record the Cloudinary public_id so we can delete it on DB rollback.
          if (uploadResult?.public_id) {
            uploadedCloudinaryPublicIds.push(uploadResult.public_id);
          }
          const isVideo = contentType.startsWith('video');
          const mediaType = isVideo ? 'VIDEO' : 'PHOTO';

          processedAttachments.push({
            fileName: baseName,
            filePath: finalUrl,
            fileSize: fileSizeBytes,
            mimeType: contentType,
            mediaType,
          });

        } catch (attError) {
          console.error(`[Webhook Attachment Error] Failed to process attachment '${baseName}':`, attError.message);
          // Clean up any local files staged in this run
          for (const stagedFile of stagedFilesToCleanup) {
            if (fs.existsSync(stagedFile)) {
              try { fs.unlinkSync(stagedFile); } catch (e) {}
            }
          }
          // P0-1: Any attachment failure MUST prevent successful processing and leave email UNREAD
          return res.status(422).json({
            success: false,
            message: `Attachment processing failed: ${attError.message}. Work order not created; email will remain unread.`,
          });
        }
      }
    }

    // 4. Begin Atomic DB Transaction (P0-7)
    const conn = await pool.getConnection();
    await conn.beginTransaction();

    let createdWorkOrderId = null;
    let createdJobNumber = null;

    try {
      // Clean title format to match client & Asana specification: [Ref / Agent - Issue]
      let cleanJobTitle = normalizedTitle
        .replace(/^works?\s+orders?\s*[-:]?\s*(?:maintenance\s+request\s*[-:]?\s*)?/i, '')
        .trim();

      if (normalizedAddress) {
        const cleanAddr = normalizedAddress.split(',')[0].trim();
        if (cleanAddr && cleanJobTitle.toLowerCase().includes(cleanAddr.toLowerCase())) {
          const parts = cleanJobTitle.split(/[-:]/);
          if (parts.length > 1) {
            cleanJobTitle = parts[parts.length - 1].trim();
          }
        }
      }

      const mgrDisplayName = manager_name || req.body.manager_name || 'Email Requester';
      
      // Property Manager vs Tenant Guard: If resident_name extracted matches manager name, protect tenant identity
      if (mgrDisplayName && normalizedResName && mgrDisplayName.toLowerCase().trim() === normalizedResName.toLowerCase().trim()) {
        console.warn(`[Webhook Quotes] ⚠️ Extracted resident_name '${normalizedResName}' equals manager_name '${mgrDisplayName}'. Guarding tenant identity.`);
        normalizedResName = 'Resident (Awaiting Details)';
      }

      // Address enhancement: If property_address has no street number (e.g. only 'Oldbury'), check subject/title for street address
      if (normalizedAddress && !/\d+/.test(normalizedAddress)) {
        const textToScan = `${subject || ''} ${cleanJobTitle || ''} ${normalizedTitle || ''}`;
        const streetMatch = textToScan.match(/\b(\d{1,4}[A-Za-z]?\s+[A-Za-z0-9\s'-]+(?:Road|Street|Avenue|Lane|Close|Court|Way|Drive|Grove|Croft|Gardens|Crescent|Place|Walk|Hill|Rise|Terrace|Square|Mews|Row))\b/i) || textToScan.match(/\b(\d{1,4}[A-Za-z]?\s+[A-Za-z\s]{3,20})/);
        if (streetMatch && !normalizedAddress.toLowerCase().includes(streetMatch[1].toLowerCase().trim())) {
          normalizedAddress = `${streetMatch[1].trim()}, ${normalizedAddress}`;
        }
      }
      
      // Look for external reference in payload (work_order_reference, reference_number, reference, job_reference)
      // or extract directly from email description (body), subject, or title
      let refNumber = req.body.work_order_reference || req.body.reference_number || req.body.reference || req.body.job_reference || null;
      if (!refNumber && normalizedDesc) {
        refNumber = extractReferenceFromText(normalizedDesc);
      }
      if (!refNumber && subject) {
        refNumber = extractReferenceFromText(subject);
      }
      if (!refNumber && normalizedTitle) {
        refNumber = extractReferenceFromText(normalizedTitle);
      }

      // Pre-assign unique job number so it can act as the fallback reference if sender didn't include one
      const randomNumber = Math.floor(1000 + Math.random() * 9000);
      const preassignedJobNumber = `JOB-2026-${randomNumber}`;

      // Client format: JOB REFERENCE/DOMAIN OF SENDER-FIRST HALF OF POSTCODE - MAX 4 WORDS OF JOB
      // e.g. "76680/apmestates-B31 - Kitchen Cupboards Peeling"
      cleanJobTitle = buildWorkReference({
        reference: refNumber,
        senderEmail: normalizedSenderEmail,
        address: normalizedAddress,
        issue: cleanJobTitle || normalizedTitle || normalizedDesc,
        managerName: mgrDisplayName,
        defaultJobNumber: preassignedJobNumber,
        description: normalizedDesc,
        subject: subject,
      });

      // 5. Call Shared Work Order Creation Service
      // Client Specification: Safety & Compliance Inspections (CP12, EICR, EPC) go straight to booking
      const compliancePatterns = [
        /\b(cp12|gas\s*safety(\s*certificate)?|gas\s*safety\s*check|landlord\s*gas\s*safety)\b/i,
        /\b(eicr|electrical\s*installation\s*condition\s*report|electrical\s*safety(\s*certificate)?)\b/i,
        /\b(epc|energy\s*performance(\s*certificate)?)\b/i,
        /\b(boiler\s*service\s*only|annual\s*boiler\s*service)\b/i,
        /\b(smoke\s*(and|&)\s*co\s*alarm(\s*testing|\s*certificate)?)\b/i
      ];
      const isComplianceInspection = compliancePatterns.some(p => p.test(cleanJobTitle) || p.test(normalizedTitle) || p.test(normalizedDesc) || p.test(subject || ''));
      const targetPipelineStage = isComplianceInspection ? 'Jobs Waiting Booking' : 'Quotes';

      const creationResult = await createWorkOrderEntity(
        {
          job_number: preassignedJobNumber,
          title: cleanJobTitle || normalizedTitle,
          resident_name: normalizedResName,
          contact_phone: normalizedPhone,
          contact_email: contact_email || null,
          property_address: normalizedAddress,
          description: normalizedDesc,
          priority: priority || 'NORMAL',
          pipeline_stage: targetPipelineStage,
          external_reference_id: normalizedRefId,
          original_sender_email: normalizedSenderEmail,
          work_order_reference: refNumber,
          manager_name: mgrDisplayName,
          manager_email: manager_email || normalizedSenderEmail,
        },
        null,
        conn
      );

      createdWorkOrderId = creationResult.workOrderId;
      createdJobNumber = creationResult.jobNumber;

      // 6. Find the quote_request_id created by triggerAutoPhotoRequest (or link as initial customer evidence)
      const [qrRows] = await conn.query(
        'SELECT id FROM quote_requests WHERE work_order_id = ? ORDER BY id DESC LIMIT 1',
        [createdWorkOrderId]
      );
      const quoteRequestId = qrRows.length > 0 ? qrRows[0].id : null;

      // 7. Insert Attachment Records into customer_media_uploads (P0-4)
      for (const media of processedAttachments) {
        await conn.query(
          `INSERT INTO customer_media_uploads 
            (work_order_id, quote_request_id, media_type, file_name, file_path, file_size_bytes, mime_type)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            createdWorkOrderId,
            quoteRequestId,
            media.mediaType,
            media.fileName,
            media.filePath,
            media.fileSize,
            media.mimeType,
          ]
        );
      }

      // 8. Commit Transaction
      await conn.commit();
      conn.release();

      // Real-Time Asana Sync: Mirror new work order in Asana Quotes column
      syncWorkOrderToAsana(createdWorkOrderId).catch(err => {
        console.warn('[Webhook Quotes] Asana sync error:', err.message);
      });

      // P0-1: Photo-request SMS/email fires ONLY after successful DB commit.
      // This guarantees the tenant is never notified for a work order that was rolled back.
      if (isComplianceInspection) {
        // Compliance jobs skip photo request and trigger automated tenant booking link immediately
        console.log(`[Webhook Quotes] 📋 Compliance/Safety job detected (${cleanJobTitle}). Auto-triggering tenant booking link.`);
        const BookingRequestService = require('../services/bookingRequest.service');
        BookingRequestService.triggerAutoBookingRequest(createdWorkOrderId).catch(err => {
          console.error('[Webhook Quotes] Error triggering compliance auto booking request:', err.message);
        });
      } else if (creationResult.shouldTriggerPhotoRequest) {
        const QuoteRequestService = require('../services/quoteRequest.service');
        QuoteRequestService.triggerAutoPhotoRequest(createdWorkOrderId).catch(err => {
          console.error('[Webhook Quotes] Error triggering post-commit photo request:', err.message);
        });
      }

      // Task 2: Instant automated acknowledgment reply sent to Property Manager upon receiving work order / quote request
      const targetManagerEmail = manager_email || normalizedSenderEmail;
      if (targetManagerEmail && typeof targetManagerEmail === 'string' && targetManagerEmail.includes('@')) {
        const notificationService = require('../services/notification.service');
        const ackMessage = isComplianceInspection
          ? 'Thank you for your email. This compliance inspection request has been booked into our schedule. We are arranging the appointment directly with the resident. If you have any questions please let us know. Thank you'
          : 'Thank you for your email, this work order has been acknowledge. We will get a quote sent over as soon as possible. If you have any questions please let me know, Thank you';

        notificationService.dispatch({
          recipientRole: 'PROPERTY_MANAGER',
          type: 'WORK_ORDER_ACKNOWLEDGED_MANAGER',
          title: `Work Order Acknowledged - #`,
          messageTemplate: ackMessage,
          contactEmail: targetManagerEmail,
          relatedEntityType: 'work_orders',
          relatedEntityId: createdWorkOrderId,
          channels: ['EMAIL'],
          structuredData: {
            jobNumber: createdJobNumber,
            workOrderId: createdWorkOrderId,
            propertyAddress: normalizedAddress,
            managerName: mgrDisplayName || 'Property Manager',
            managerEmail: targetManagerEmail,
            message: ackMessage,
          }
        }).catch(err => {
          console.error('[Webhook Quotes] Error dispatching manager acknowledgment auto-reply:', err.message);
        });

        // Record timestamp in work_orders
        pool.query(
          'UPDATE work_orders SET manager_ack_email_sent_at = NOW() WHERE id = ?',
          [createdWorkOrderId]
        ).catch(err => {
          console.error('[Webhook Quotes] Error recording manager_ack_email_sent_at:', err.message);
        });
      }

      console.log(`[Webhook Quotes] ✓ Successfully created Work Order #${createdJobNumber} (ID: ${createdWorkOrderId}) from email reference ${normalizedRefId}`);

      return res.status(201).json({
        success: true,
        workOrderId: createdWorkOrderId,
        jobNumber: createdJobNumber,
        attachmentsCount: processedAttachments.length,
        message: 'Work order created successfully from email automation.',
      });

    } catch (dbError) {
      await conn.rollback();
      conn.release();

      // P0-2: Best-effort Cloudinary cleanup after DB rollback.
      // The original DB error is preserved and re-thrown regardless of cleanup outcome.
      if (uploadedCloudinaryPublicIds.length > 0) {
        try {
          const cloudinary = require('cloudinary').v2;
          for (const publicId of uploadedCloudinaryPublicIds) {
            try {
              await cloudinary.uploader.destroy(publicId);
              console.log(`[Webhook Quotes] Cloudinary cleanup: deleted orphan object '${publicId}'`);
            } catch (cdnErr) {
              console.error(`[Webhook Quotes] Cloudinary cleanup FAILED for '${publicId}':`, cdnErr.message);
            }
          }
        } catch (cdnModuleErr) {
          console.error('[Webhook Quotes] Could not load cloudinary module for cleanup:', cdnModuleErr.message);
        }
      }

      // P0-6: Handle concurrent duplicate insert race condition (MySQL ER_DUP_ENTRY / 1062)
      if (dbError.code === 'ER_DUP_ENTRY' || dbError.errno === 1062) {
        console.warn(`[Webhook Quotes] ⚡ Concurrent duplicate detected for reference: ${normalizedRefId}`);
        const [dupCheck] = await pool.query(
          'SELECT id, job_number FROM work_orders WHERE external_reference_id = ? LIMIT 1',
          [normalizedRefId]
        );
        if (dupCheck.length > 0) {
          return res.status(200).json({
            success: true,
            duplicated: true,
            workOrderId: dupCheck[0].id,
            jobNumber: dupCheck[0].job_number,
            message: 'Duplicate webhook caught on constraint. Work order already exists.',
          });
        }
      }

      console.error('[Webhook Quotes DB Error]', dbError);
      throw dbError;
    }

  } catch (error) {
    console.error('[Webhook Fatal Error]', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Internal server error while processing quote webhook.',
    });
  }
};

/**
 * Handle incoming Property Manager approval or rejection reply email
 * Route: POST /api/v1/webhooks/manager-reply
 */
const handleManagerApprovalReply = async (req, res) => {
  try {
    const { subject, body, bodySnippet, fromEmail, fromName, jobNumber, reference } = req.body;
    const textContent = `${subject || ''}\n${bodySnippet || ''}\n${body || ''}`;

    // 1. Extract Job Number (e.g. #JOB-2026-7014 or JOB-2026-7014)
    let targetJobNumber = jobNumber;
    if (!targetJobNumber && textContent) {
      const match = textContent.match(/#(JOB-\d{4}-\d{3,6})/i) || textContent.match(/\b(JOB-\d{4}-\d{3,6})\b/i);
      if (match) targetJobNumber = match[1].toUpperCase();
    }

    // 2. Extract Work Reference (e.g. 88421, Ref No: 88421, WO-12345)
    let targetRef = reference;
    if (!targetRef && textContent) {
      targetRef = extractReferenceFromText(textContent);
    }

    // 3. Fallback: Search by sender manager email for recent Completed Quotes work order
    if (!targetJobNumber && !targetRef && fromEmail) {
      try {
        const [recentQuote] = await pool.query(
          `SELECT id, job_number FROM work_orders 
           WHERE (manager_email = ? OR original_sender_email = ?) 
             AND pipeline_stage = 'Completed Quotes'
           ORDER BY id DESC LIMIT 1`,
          [fromEmail.trim(), fromEmail.trim()]
        );
        if (recentQuote.length > 0) {
          targetJobNumber = recentQuote[0].job_number;
          console.log(`[Webhook Manager Reply] Inferred target work order #${targetJobNumber} from sender email ${fromEmail}`);
        }
      } catch (err) {
        console.warn('[Webhook Manager Reply] Error during fallback email lookup:', err.message);
      }
    }

    if (!targetJobNumber && !targetRef) {
      console.warn('[Webhook Manager Reply] Could not extract Job Number or Reference from email:', subject);
      return res.status(400).json({
        success: false,
        message: 'Could not extract Job Number or Reference ID from email.',
      });
    }

    // 3. Locate target work order in database
    let sql = 'SELECT id, job_number, title, pipeline_stage, manager_approval_status, resident_name, contact_phone, contact_email FROM work_orders WHERE ';
    const params = [];
    if (targetJobNumber) {
      sql += 'job_number = ?';
      params.push(targetJobNumber);
    } else {
      sql += '(work_order_reference = ? OR external_reference_id = ? OR title LIKE ?)';
      params.push(targetRef, targetRef, `%${targetRef}%`);
    }

    const [rows] = await pool.query(sql, params);
    if (rows.length === 0) {
      console.warn(`[Webhook Manager Reply] No matching work order found for Job: ${targetJobNumber || targetRef}`);
      return res.status(404).json({
        success: false,
        message: `No work order found matching Job Number/Reference: ${targetJobNumber || targetRef}`,
      });
    }

    const job = rows[0];

    // 4. Smart Intent Classification (Approval vs Rejection vs Ambiguous)
    const approvalPatterns = [
      /\b(approved|approve|proceed|go\s*ahead|accepted|accept|confirmed|proceeding)\b/i,
      /quote\s*(is\s*)?approved/i,
      /proceed\s*(with\s*(the\s*)?(quote|work|repair|job))?/i,
      /go\s*ahead\s*(with\s*(the\s*)?(quote|work|repair|job))?/i,
      /approval\s*confirmed/i,
      /please\s*(proceed|go\s*ahead|approve)/i,
      /ok\s*to\s*proceed/i,
      /customer\s*(accepts|approves)\s*quote/i,
      /partial\s*approval/i,
      /approved\s*up\s*to\s*([£$€]?\d+)/i,
    ];

    const rejectionPatterns = [
      /\b(reject|rejected|declined|decline|cancel|cancelled|do\s*not\s*proceed|too\s*expensive|unapproved)\b/i,
      /quote\s*(is\s*)?rejected/i,
      /not\s*proceeding/i,
    ];

    const isApproval = approvalPatterns.some(p => p.test(textContent));
    const isRejection = rejectionPatterns.some(p => p.test(textContent));

    if (isRejection && !isApproval) {
      // Manager Rejected Quote
      const cleanSnippet = (bodySnippet || body || 'Rejected by Property Manager via email.').trim().substring(0, 255);
      await pool.query(
        `UPDATE work_orders SET 
          manager_approval_status = 'REJECTED',
          manager_approval_notes = ?
         WHERE id = ?`,
        [cleanSnippet, job.id]
      );

      try {
        await syncWorkOrderToAsana(job.id);
      } catch (err) {
        console.warn('[Webhook Manager Reply] Asana sync error on rejection:', err.message);
      }

      console.log(`[Webhook Manager Reply] ❌ Work order #${job.job_number} marked as REJECTED by Property Manager.`);
      return res.status(200).json({
        success: true,
        action: 'REJECTED',
        workOrderId: job.id,
        jobNumber: job.job_number,
        message: `Work Order #${job.job_number} marked as REJECTED by Property Manager.`,
      });
    }

    if (isApproval) {
      // Manager Approved Quote!
      const cleanSnippet = (bodySnippet || body || 'Approved, please proceed.').trim().substring(0, 255);
      await pool.query(
        `UPDATE work_orders SET 
          manager_approval_status = 'APPROVED',
          manager_approval_notes = ?,
          pipeline_stage = 'Jobs Waiting Booking'
         WHERE id = ?`,
        [cleanSnippet, job.id]
      );

      // Trigger automatic booking request SMS & email to tenant
      const BookingRequestService = require('../services/bookingRequest.service');
      await BookingRequestService.triggerAutoBookingRequest(job.id).catch(err => {
        console.error('[Webhook Manager Reply] Error triggering booking request:', err.message);
      });

      // Sync to Asana immediately so Asana board moves to Jobs Waiting Booking
      try {
        await syncWorkOrderToAsana(job.id);
      } catch (asanaErr) {
        console.warn('[Webhook Manager Reply] Asana sync error on approval:', asanaErr.message);
      }

      // Dispatch in-app notification to Office Admins
      try {
        const notificationService = require('../services/notification.service');
        const [admins] = await pool.query("SELECT id FROM users WHERE role = 'OFFICE_ADMIN'");
        for (const admin of admins) {
          await notificationService.createNotification({
            recipientUserId: admin.id,
            type: 'MANAGER_APPROVED',
            title: `Manager Approved: #${job.job_number}`,
            message: `Property Manager approved quote for #${job.job_number} ("${cleanSnippet}"). Moved to Jobs Waiting Booking.`,
            relatedEntityType: 'work_orders',
            relatedEntityId: job.id,
            actionUrl: '/admin/pipeline?stage=Jobs Waiting Booking',
          }).catch(e => console.warn('[Webhook Manager Reply] admin notif error:', e.message));
        }
      } catch (notifErr) {
        console.warn('[Webhook Manager Reply] Admin notification error:', notifErr.message);
      }

      console.log(`[Webhook Manager Reply] ✓ Work order #${job.job_number} AUTO-APPROVED by Property Manager. Moved to Jobs Waiting Booking.`);
      return res.status(200).json({
        success: true,
        action: 'APPROVED',
        workOrderId: job.id,
        jobNumber: job.job_number,
        message: `Work Order #${job.job_number} automatically APPROVED and moved to Jobs Waiting Booking.`,
      });
    }

    // Ambiguous intent (e.g. asking a question / discount) -> Keep pending for human review
    console.log(`[Webhook Manager Reply] Ambiguous email received for #${job.job_number}. Leaving for manual office review.`);
    return res.status(200).json({
      success: true,
      action: 'PENDING_HUMAN_REVIEW',
      workOrderId: job.id,
      jobNumber: job.job_number,
      message: 'Email intent was ambiguous. Left pending for manual review.',
    });

  } catch (error) {
    console.error('[Webhook Manager Reply Fatal Error]', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Internal server error processing manager approval.',
    });
  }
};

module.exports = {
  handleIncomingEmailQuote,
  handleManagerApprovalReply,
};
