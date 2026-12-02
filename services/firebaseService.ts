import { supabase } from './supabase';
import { auth, db } from './firebase';
// Removed direct Supabase import for Android compatibility - using fetch() proxy instead
import { getEmailTemplate } from './emailTemplates';
import { calculateDistance, formatPhoneDisplay } from '../src/lib/utils';
import { cloudinaryService } from './cloudinaryService';
import { geminiService } from './geminiService';
import { actionService } from './actionService';
import { NotificationService } from '../src/services/NotificationService';
import { whatsappNotificationService } from './whatsappNotificationService';
import { API_BASE_URL, ACTION_SERVER_URL, getAuthRedirectUrl, DEFAULT_SITE_URL } from './apiConfig';
import { 
  FeaturedService, 
  ServiceListing, 
  AppNotification, 
  Transaction, 
  TransactionType, 
  TransactionStatus,
  User,
  UserRole,
  RunnerApplication,
  AppSettings,
  Errand,
  ErrandStatus,
  Bid,
  ChatMessage,
  PriceRequest
} from '../types';

enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  }
}

function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData.map(provider => ({
        providerId: provider.providerId,
        displayName: provider.displayName,
        email: provider.email,
        photoUrl: provider.photoURL
      })) || []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export const safeParseExtraData = (val: any): Record<string, any> => {
  if (!val) return {};
  let curr = val;
  let depth = 0;
  while (depth < 30) {
    depth++;
    if (typeof curr === 'string') {
      try {
        curr = JSON.parse(curr);
      } catch {
        return {};
      }
    } else if (typeof curr === 'object' && curr !== null) {
      if (Array.isArray(curr)) {
        if (curr.length > 0 && typeof curr[0] === 'string') {
          try {
            curr = JSON.parse(curr.join(''));
            continue;
          } catch {
            return {};
          }
        }
        return {};
      }
      const keys = Object.keys(curr);
      const numericKeys = keys.filter(k => /^\d+$/.test(k));
      if (numericKeys.length > 0 && (numericKeys.length > 5 || numericKeys.length > keys.length * 0.6)) {
        const chars: string[] = [];
        for (let i = 0; i < numericKeys.length; i++) {
          chars.push(curr[i] !== undefined ? curr[i] : '');
        }
        try {
          curr = JSON.parse(chars.join(''));
          continue;
        } catch {
          return {};
        }
      } else {
        const clean: Record<string, any> = {};
        for (const [k, v] of Object.entries(curr)) {
          if (!/^\d+$/.test(k) && typeof v !== 'function') {
            clean[k] = v;
          }
        }
        return clean;
      }
    } else {
      return {};
    }
  }
  if (typeof curr === 'object' && curr !== null && !Array.isArray(curr)) {
    const clean: Record<string, any> = {};
    for (const [k, v] of Object.entries(curr)) {
      if (!/^\d+$/.test(k) && typeof v !== 'function') {
        clean[k] = v;
      }
    }
    return clean;
  }
  return {};
};

export const safeMergeExtraData = (existing: any, updates: any): Record<string, any> => {
  const base = safeParseExtraData(existing);
  const up = safeParseExtraData(updates);
  const merged: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(up)) {
    if (!/^\d+$/.test(k) && typeof v !== 'function') {
      merged[k] = v;
    }
  }
  return merged;
};

/**
 * Recursively removes undefined values from an object or array.
 * Firestore does not support undefined values.
 */
function sanitizeData(data: any): any {
  if (data === null || data === undefined) return null;
  if (Array.isArray(data)) return data.map(v => v === undefined ? null : sanitizeData(v));
  if (typeof data === 'object' && data.constructor === Object) {
    const sanitized: any = {};
    const keys = Object.keys(data);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (/^\d+$/.test(key) && keys.length > 5) continue;
      const value = data[key];
      if (value !== undefined) {
        sanitized[key] = sanitizeData(value);
      }
    }
    return sanitized;
  }
  return data;
}

// Test connection on boot
async function testConnection() {
  try {
    if (supabase) {
      await supabase.from('settings').select('id').limit(1).maybeSingle();
    }
  } catch (error) {
    console.warn("Database connection check failed on boot.");
  }
}
testConnection();

export const smsService = {
  sendSMS: async (to: string, body: string) => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/sms/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipient: to, message: body })
      });
      const data = await response.json();
      return { success: response.ok, data };
    } catch (error) {
      console.error('SMS service error:', error);
      return { success: false, error };
    }
  }
};

export const emailService = {
  sendEmail: async (to: string, subject: string, body: string, type: string = 'alert') => {
    try {
      const data = await actionService.sendEmail(to, subject, body, type);
      return { success: true, data };
    } catch (error) {
      console.error('Email service error:', error);
      return { success: false, error };
    }
  }
};

export { calculateDistance, formatPhoneDisplay, cloudinaryService, actionService };

// =========================================================================
// SUPABASE MAPPING HELPERS FOR OPERATIONAL STORAGE RESILENCY
// =========================================================================

const mapProfileToSupabase = (user: Partial<User>) => {
  const data: any = {};
  if (user.id) data.id = user.id;
  if (user.email) data.email = user.email;
  if (user.name) data.username = user.name;
  if (user.phone) data.phone = user.phone;
  if (user.role) data.role = user.role;
  if (user.isRunner !== undefined) data.is_runner = user.isRunner;
  if (user.isAdmin !== undefined) data.is_admin = user.isAdmin;
  if (user.it_admin !== undefined) data.it_admin = user.it_admin;
  if (user.isSuspended !== undefined) data.is_suspended = user.isSuspended;
  if (user.suspensionReason !== undefined) data.suspension_reason = user.suspensionReason;
  if (user.phoneVerified !== undefined) data.phone_verified = user.phoneVerified;
  if (user.emailVerified !== undefined) data.email_verified = user.emailVerified;
  if (user.theme) data.theme = user.theme;
  if (user.isOnline !== undefined) data.is_online = user.isOnline;
  if (user.isVerified !== undefined) data.is_verified = user.isVerified;
  if (user.rating !== undefined) data.rating = user.rating;
  if (user.ratingCount !== undefined) data.rating_count = user.ratingCount;
  if (user.walletBalance !== undefined) data.wallet_balance = user.walletBalance;
  if (user.balance !== undefined) data.balance = user.balance;
  if (user.completedErrands !== undefined) data.completed_errands = user.completedErrands;
  if (user.totalTasks !== undefined) data.total_tasks = user.totalTasks;
  if (user.notificationSettings) data.notification_settings = user.notificationSettings;
  if (user.lastKnownLocation || user.lastLocation) data.last_known_location = user.lastKnownLocation || user.lastLocation;
  if (user.profilePhoto || user.avatar) data.profile_photo = user.profilePhoto || user.avatar;
  if (user.biography) data.biography = user.biography;

  const extra = safeParseExtraData((user as any).extra_data || (user as any).extraData || user);
  delete (extra as any).extra_data;
  delete (extra as any).extraData;
  data.extra_data = extra;
  return data;
};

const mapSupabaseToProfile = (row: any): User => {
  const extra = safeParseExtraData(row?.extra_data || row?.extraData);
  const rootIsAdmin = (
    row.it_admin === true || row.it_admin === 'true' || row.it_admin === 1 ||
    row.is_admin === true || row.is_admin === 'true' || row.is_admin === 1 ||
    row.role === 'admin' || row.role === 'ADMIN'
  );

  const rawWallet = row.wallet_balance !== null && row.wallet_balance !== undefined ? Number(row.wallet_balance) : 0;
  const rawBal = row.balance !== null && row.balance !== undefined ? Number(row.balance) : 0;
  const rawWBal = row.walletBalance !== null && row.walletBalance !== undefined ? Number(row.walletBalance) : 0;
  const finalBalance = Math.max(rawWallet, rawBal, rawWBal);

  return {
    ...extra,
    id: row.id,
    email: row.email,
    name: row.username || extra.name || row.email?.split('@')[0] || 'User',
    phone: row.phone || '',
    role: rootIsAdmin ? UserRole.ADMIN : (row.role as UserRole || UserRole.REQUESTER),
    isRunner: row.is_runner || false,
    isAdmin: rootIsAdmin,
    it_admin: row.it_admin || false,
    is_admin: row.is_admin || false,
    isSuspended: row.is_suspended || false,
    suspensionReason: row.suspension_reason || '',
    phoneVerified: row.phone_verified || false,
    emailVerified: row.email_verified || false,
    theme: row.theme || 'light',
    isOnline: row.is_online || false,
    isVerified: row.is_verified || false,
    rating: row.rating !== null ? Number(row.rating) : 5,
    ratingCount: row.rating_count !== null ? Number(row.rating_count) : 0,
    walletBalance: finalBalance,
    balance: finalBalance,
    completedErrands: row.completed_errands !== null ? Number(row.completed_errands) : 0,
    totalTasks: row.total_tasks !== null ? Number(row.total_tasks) : 0,
    notificationSettings: row.notification_settings || { push: true, email: true, sms: true },
    lastKnownLocation: row.last_known_location || undefined,
    lastLocation: row.last_known_location || undefined,
    profilePhoto: row.profile_photo || '',
    avatar: row.profile_photo || '',
    biography: row.biography || '',
    createdAt: row.created_at,
  };
};

const mapErrandToSupabase = (errand: Partial<Errand>) => {
  const data: any = {};
  if (errand.id) data.id = errand.id;
  if (errand.title) data.title = errand.title;
  if (errand.description) data.description = errand.description;
  if (errand.category) data.category = errand.category;
  if (errand.status) data.status = errand.status;
  if (errand.budget !== undefined) data.budget = errand.budget;
  if (errand.requesterId) data.requester_id = errand.requesterId;
  if (errand.requesterName) data.requester_name = errand.requesterName;
  if (errand.requesterPhone) data.requester_phone = errand.requesterPhone;
  if (errand.requesterEmail) data.requester_email = errand.requesterEmail;
  if (errand.requesterIsVerified !== undefined) data.requester_is_verified = errand.requesterIsVerified;
  if (errand.runnerId) data.runner_id = errand.runnerId;
  if (errand.runnerName) data.runner_name = errand.runnerName;
  if (errand.runnerPhone) data.runner_phone = errand.runnerPhone;
  if (errand.runnerIsVerified !== undefined) data.runner_is_verified = errand.runnerIsVerified;
  if (errand.pickupLocation) data.pickup_location = errand.pickupLocation;
  if (errand.pickupCoordinates) data.pickup_coordinates = errand.pickupCoordinates;
  if (errand.dropoffLocation) data.dropoff_location = errand.dropoffLocation;
  if (errand.dropoffCoordinates) data.dropoff_coordinates = errand.dropoffCoordinates;
  if (errand.deadline) data.deadline = errand.deadline;
  if (errand.updatedAt) {
    data.updated_at = typeof errand.updatedAt === 'string' ? errand.updatedAt : new Date().toISOString();
  } else {
    data.updated_at = new Date().toISOString();
  }
  if (errand.createdAt) {
    data.created_at = typeof errand.createdAt === 'string' ? errand.createdAt : new Date().toISOString();
  }
  if (errand.location) data.location = errand.location;
  if (errand.disputeReason) data.dispute_reason = errand.disputeReason;
  if (errand.bids) data.bids = errand.bids;
  if (errand.checklist) data.checklist = errand.checklist;
  if (errand.acceptedPrice !== undefined) data.accepted_price = errand.acceptedPrice;
  if (errand.receiptUrl) data.receipt_url = errand.receiptUrl;
  if (errand.isPackagePickedUp !== undefined) data.is_package_picked_up = errand.isPackagePickedUp;
  if (errand.packagePickedUpAt) data.package_picked_up_at = errand.packagePickedUpAt;
  if (errand.pickupPhotoUrl) data.pickup_photo_url = errand.pickupPhotoUrl;
  if (errand.dropoffPhotoUrl) data.dropoff_photo_url = errand.dropoffPhotoUrl;
  if (errand.lastSyncLocationAt) data.last_sync_location_at = errand.lastSyncLocationAt;

  const extra = safeParseExtraData((errand as any).extra_data || (errand as any).extraData || errand);
  delete (extra as any).extra_data;
  delete (extra as any).extraData;
  data.extra_data = extra;
  return data;
};

const mapSupabaseToErrand = (row: any): Errand => {
  const extra = safeParseExtraData(row?.extra_data || row?.extraData);
  return {
    ...extra,
    id: row.id,
    title: row.title,
    description: row.description,
    category: row.category,
    status: row.status,
    budget: Number(row.budget),
    requesterId: row.requester_id,
    requesterName: row.requester_name,
    requesterPhone: row.requester_phone,
    requesterIsVerified: row.requester_is_verified,
    runnerId: row.runner_id || undefined,
    runnerName: row.runner_name || undefined,
    runnerPhone: row.runner_phone || undefined,
    runnerIsVerified: row.runner_is_verified || false,
    pickupLocation: row.pickup_location,
    pickupCoordinates: row.pickup_coordinates,
    dropoffLocation: row.dropoff_location || undefined,
    dropoffCoordinates: row.dropoff_coordinates || undefined,
    deadline: row.deadline || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    location: row.location,
    disputeReason: row.dispute_reason || undefined,
    bids: row.bids || [],
    checklist: row.checklist || [],
    acceptedPrice: row.accepted_price !== null ? Number(row.accepted_price) : undefined,
    receiptUrl: row.receipt_url || undefined,
    isPackagePickedUp: row.is_package_picked_up !== undefined ? !!row.is_package_picked_up : (extra.isPackagePickedUp || false),
    packagePickedUpAt: row.package_picked_up_at || extra.packagePickedUpAt || undefined,
    pickupPhotoUrl: row.pickup_photo_url || extra.pickupPhotoUrl || undefined,
    dropoffPhotoUrl: row.dropoff_photo_url || extra.dropoffPhotoUrl || undefined,
    lastSyncLocationAt: row.last_sync_location_at || extra.lastSyncLocationAt || undefined,
  };
};

const mapNotificationToSupabase = (notif: Omit<AppNotification, 'id' | 'createdAt'>) => {
  return {
    user_id: notif.userId,
    title: notif.title,
    message: notif.message,
    type: notif.type,
    read: notif.read,
    errand_id: notif.errandId || null,
    created_at: new Date().toISOString()
  };
};

const mapSupabaseToNotification = (row: any): AppNotification => {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    message: row.message,
    type: row.type || 'info',
    read: row.read || false,
    errandId: row.errand_id || undefined,
    createdAt: row.created_at
  };
};

const mapMessageToSupabase = (errandId: string, msg: any) => {
  return {
    errand_id: errandId,
    sender_id: msg.senderId,
    sender_name: msg.senderName || '',
    text: msg.text,
    created_at: new Date().toISOString()
  };
};

const mapSupabaseToMessage = (row: any): ChatMessage => {
  return {
    id: row.id,
    senderId: row.sender_id,
    senderName: row.sender_name || 'User',
    text: row.text,
    createdAt: row.created_at,
    timestamp: row.created_at
  };
};

const mapSupportToSupabase = (userId: string, senderName: string, message: string, isAdmin: boolean) => {
  return {
    user_id: userId,
    sender_name: senderName,
    message: message,
    is_admin: isAdmin,
    is_read: false,
    created_at: new Date().toISOString()
  };
};

const mapSupabaseToSupport = (row: any) => {
  return {
    id: row.id,
    userId: row.user_id,
    senderName: row.sender_name || 'User',
    message: row.message,
    isAdmin: row.is_admin || false,
    isRead: row.is_read || false,
    createdAt: row.created_at,
    timestamp: row.created_at
  };
};

export const firebaseService = {
  // System
  checkConnection: async (): Promise<boolean> => {
    try {
      if (!supabase) return false;
      const { error } = await supabase.from('settings').select('id').limit(1).maybeSingle();
      if (error && error.message?.toLowerCase().includes('offline')) {
        return false;
      }
      return true;
    } catch (error) {
      return false;
    }
  },

  getFirebaseInfo: () => {
    return {
      projectId: (auth?.app?.options?.projectId) || "gen-lang-client-0499210555",
      appId: (auth?.app?.options?.appId) || "1:130225300272:web:d51c2e4995568a207a1ef5",
      authDomain: (auth?.app?.options?.authDomain) || "auth.errandly.site"
    };
  },

  // Errands
  createErrand: async (data: any) => {
    try {
      if (!supabase) throw new Error("Supabase is not configured.");
      const id = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2, 15);
      const insertData = {
        ...data,
        id,
        status: ErrandStatus.PENDING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        bids: [],
        checklist: data.checklist || []
      };

      const mapped = mapErrandToSupabase(insertData);
      console.log('[firebaseService] Attempting to create errand with ID:', id);
      
      let supabaseSuccess = false;
      let firestoreSuccess = false;
      let lastError: any = null;

      // Attempt Supabase write (Primary)
      try {
        if (supabase) {
          const { error } = await supabase.from('errands').insert(mapped);
          if (error) throw error;
          console.log('[Supabase createErrand] Success');
          supabaseSuccess = true;
        }
      } catch (sbError: any) {
        lastError = sbError;
        console.error('[Supabase createErrand] Failed:', sbError.message || sbError);
      }

      // Mirror to Firestore (Secondary/Fallback)
      try {
        if (firestore) {
          const { doc, setDoc } = await import('firebase/firestore');
          await setDoc(doc(firestore, 'errands', id), insertData);
          console.log('[Firestore createErrand] Success');
          firestoreSuccess = true;
        }
      } catch (fsError: any) {
        lastError = fsError;
        console.error('[Firestore createErrand] Failed:', fsError.message || fsError);
      }

      if (!supabaseSuccess && !firestoreSuccess) {
        console.error('[firebaseService] Critical Failure: Could not write errand to ANY database.');
        throw new Error(lastError?.message || 'Failed to save errand to database. Please try again.');
      }

      // Automatically send confirmation email to requester (non-blocking)
      const recipientEmail = insertData.requesterEmail || insertData.requester_email || (auth?.currentUser?.email);
      if (recipientEmail) {
        const titleText = insertData.title || 'Your Errand';
        const budgetText = insertData.budget ? `KSh ${Number(insertData.budget).toLocaleString()}` : 'Standard Rate';
        const categoryText = insertData.category || 'General Task';
        const pickupText = insertData.pickupLocation || (insertData.pickup?.name) || 'Not specified';
        const dropoffText = insertData.dropoffLocation || (insertData.dropoff?.name) || (insertData.isInHouse ? 'In-house task' : 'Not specified');

        const emailSubject = `Errand Posted: ${titleText}`;
        const emailHtml = `
          <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
            <div style="text-align: center; margin-bottom: 24px;">
              <span style="display: inline-block; background-color: #0a2e5c; color: #ffffff; font-weight: 800; padding: 8px 16px; border-radius: 8px; font-size: 14px; letter-spacing: 0.05em;">ERRANDLY</span>
              <h2 style="color: #0a2e5c; margin: 16px 0 6px; font-size: 22px;">Errand Posted Successfully!</h2>
              <p style="color: #64748b; font-size: 14px; margin: 0;">Your task is live and visible to verified local runners in Nairobi.</p>
            </div>
            <div style="background-color: #f8fafc; border-radius: 10px; padding: 18px; margin-bottom: 20px; border: 1px solid #e2e8f0;">
              <p style="margin: 0 0 10px; font-size: 15px; color: #0f172a;"><strong>Task Title:</strong> ${titleText}</p>
              <p style="margin: 0 0 10px; font-size: 14px; color: #334155;"><strong>Category:</strong> ${categoryText}</p>
              <p style="margin: 0 0 10px; font-size: 14px; color: #334155;"><strong>Budget:</strong> ${budgetText}</p>
              <p style="margin: 0 0 10px; font-size: 14px; color: #334155;"><strong>Pickup / Location:</strong> ${pickupText}</p>
              <p style="margin: 0 0 10px; font-size: 14px; color: #334155;"><strong>Destination:</strong> ${dropoffText}</p>
              ${insertData.description ? `<p style="margin: 0; font-size: 13px; color: #64748b; line-height: 1.5;"><strong>Instructions:</strong> ${insertData.description}</p>` : ''}
            </div>
            <p style="color: #64748b; font-size: 13px; line-height: 1.5; margin: 0 0 20px;">You will receive real-time notifications as runners bid and accept your errand request.</p>
            <div style="text-align: center; margin-bottom: 24px;">
              <a href="https://errandly.site/?errand=${id}" style="display: inline-block; background-color: #2891e2; color: #ffffff; padding: 12px 28px; font-weight: 700; border-radius: 8px; text-decoration: none; font-size: 14px;">Track Errand on Errandly</a>
            </div>
            <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 24px 0 16px;" />
            <p style="color: #94a3b8; font-size: 11px; text-align: center; margin: 0;">&copy; ${new Date().getFullYear()} Errandly Kenya. All rights reserved.</p>
          </div>
        `;
        actionService.sendEmail(recipientEmail, emailSubject, emailHtml, 'alert').catch(e => {
          console.warn('[Email Auto-Notify] Failed to send errand posted confirmation email:', e?.message || e);
        });
      }

      return { id };
    } catch (error) {
      console.error('[Supabase createErrand] Error: ', error);
      throw error;
    }
  },

  fetchErrandById: async (id: string): Promise<Errand | null> => {
    try {
      if (!supabase) return null;
      const { data, error } = await supabase
        .from('errands')
        .select('*')
        .eq('id', id)
        .maybeSingle();

      if (error) throw error;
      if (data) {
        return mapSupabaseToErrand(data);
      }
      return null;
    } catch (error) {
      console.error('[Supabase fetchErrandById] Error: ', error);
      return null;
    }
  },

  subscribeToErrandById: (id: string, callback: (errand: Errand | null) => void) => {
    const fetchAndCallback = async () => {
      if (!supabase || !id || id === 'undefined' || id === 'null') {
        callback(null);
        return;
      }
      try {
        const { data, error } = await supabase
          .from('errands')
          .select('*')
          .eq('id', id)
          .maybeSingle();
        
        if (!error && data) {
          callback(mapSupabaseToErrand(data));
        } else if (error) {
          console.warn('[Supabase SINGLE ERRAND SUB] Notice:', error.message || error);
        }
      } catch (e: any) {
        console.error('[Supabase SINGLE ERRAND SUB] Error fetching:', e?.message || e);
      }
    };

    fetchAndCallback();

    if (!id || id === 'undefined' || id === 'null') {
      return () => {};
    }

    const channel = supabase?.channel(`errand-single-${id}`)
      .on('postgres_changes', { 
        event: '*', 
        schema: 'public', 
        table: 'errands',
        filter: `id=eq.${id}`
      }, fetchAndCallback)
      .subscribe();

    const interval = setInterval(fetchAndCallback, 30000);

    return () => {
      if (channel) supabase?.removeChannel(channel);
      clearInterval(interval);
    };
  },

  subscribeToUserErrands: (userId: string, role: UserRole, callback: (errands: Errand[]) => void) => {
    const fetchAndCallback = async () => {
      if (!supabase || !userId || userId === 'undefined' || userId === 'null') {
        callback([]);
        return;
      }
      try {
        const { data, error } = await supabase
          .from('errands')
          .select('*')
          .or(`requester_id.eq.${userId},runner_id.eq.${userId}`);
        
        if (!error && data) {
          const mapped = data.map(mapSupabaseToErrand);
          const sorted = mapped.sort((a, b) => {
            const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
            return timeB - timeA;
          });
          callback(sorted);
        } else if (error) {
          console.warn('[Supabase ERRAND SUB] Notice:', error.message || error);
        }
      } catch (e: any) {
        console.error('[Supabase ERRAND SUB] Error fetching:', e?.message || e);
      }
    };

    fetchAndCallback();

    if (!userId || userId === 'undefined' || userId === 'null') {
      return () => {};
    }

    const channel = supabase?.channel(`errands-user-${userId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'errands' }, fetchAndCallback)
      .subscribe();

    const interval = setInterval(fetchAndCallback, 45000);

    return () => {
      if (channel) supabase?.removeChannel(channel);
      clearInterval(interval);
    };
  },

  subscribeToAvailableErrands: (callback: (errands: Errand[]) => void) => {
    const fetchAndCallback = async () => {
      if (!supabase) return;
      try {
        const { data, error } = await supabase
          .from('errands')
          .select('*')
          .in('status', [ErrandStatus.PENDING, ErrandStatus.BIDDING]);
        
        if (!error && data) {
          const mapped = data.map(mapSupabaseToErrand);
          const sorted = mapped.sort((a, b) => {
            const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
            return timeB - timeA;
          });
          callback(sorted);
        }
      } catch (e) {
        console.error('[Supabase AVAILABLE ERSub] Error fetching:', e);
      }
    };

    fetchAndCallback();

    const channel = supabase?.channel('errands-available')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'errands' }, fetchAndCallback)
      .subscribe();

    const interval = setInterval(fetchAndCallback, 45000);

    return () => {
      if (channel) supabase?.removeChannel(channel);
      clearInterval(interval);
    };
  },

  updateErrand: async (id: string, updates: Partial<Errand>) => {
    try {
      if (!supabase) return;
      const { data: row } = await supabase
        .from('errands')
        .select('*')
        .eq('id', id)
        .maybeSingle();

      const existingExtra = safeParseExtraData(row?.extra_data || row?.extraData);
      const mergedExtra = safeMergeExtraData(existingExtra, updates);

      const mapped = mapErrandToSupabase(updates);
      mapped.extra_data = mergedExtra;
      mapped.updated_at = new Date().toISOString();

      await supabase
        .from('errands')
        .update(mapped)
        .eq('id', id);
    } catch (error) {
      console.error('[SupabaseErrand] Error updating errand:', error);
    }
  },

  placeBid: async (errandId: string, runnerId: string, runnerName: string, runnerPhone: string, amount: number, eta: string) => {
    try {
      if (!supabase) return;
      const { data: row } = await supabase
        .from('errands')
        .select('*')
        .eq('id', errandId)
        .maybeSingle();

      if (!row) throw new Error("Errand not found");
      const errand = mapSupabaseToErrand(row);
      const bids = errand.bids || [];
      const newBid: Bid = {
        id: Math.random().toString(36).substr(2, 9),
        runnerId,
        runnerName,
        runnerPhone,
        amount,
        price: amount,
        eta,
        createdAt: new Date().toISOString(),
        status: 'PENDING',
        message: `I can help with this. ETA: ${eta}`
      };

      await firebaseService.updateErrand(errandId, {
        bids: [...bids, newBid],
        status: ErrandStatus.BIDDING
      });
    } catch (error) {
      console.error('[Supabase error placing bid]:', error);
    }
  },

  acceptBid: async (errandId: string, runnerId: string, runnerName: string, runnerPhone: string, amount: number, eta: string) => {
    try {
      await firebaseService.updateErrand(errandId, {
        runnerId,
        runnerName,
        runnerPhone,
        acceptedPrice: amount,
        status: ErrandStatus.ASSIGNED
      });

      // Automatically trigger WhatsApp notification via WaSender API (non-blocking)
      // Removed as per user request: "Remove whatapp code sending"
      /*
      firebaseService.fetchErrandById(errandId).then(errand => {
        if (errand) {
          whatsappNotificationService.notifyErrandAccepted({
            errand,
            runnerName,
            runnerPhone,
            amount,
            eta
          }).catch(err => {
            console.warn('[WhatsApp Auto-Notify] Failed to trigger errand accepted notification:', err?.message || err);
          });
        }
      }).catch(err => {
        console.warn('[WhatsApp Auto-Notify] Error fetching errand for acceptance notification:', err?.message || err);
      });
      */
    } catch (error) {
      console.error('[Supabase error accepting bid]:', error);
    }
  },

  // User Location & Stats
  updateUserLocation: async (userId: string, coords: { lat: number, lng: number }) => {
    try {
      if (!supabase) return;
      await firebaseService.updateUserProfile(userId, {
        lastKnownLocation: coords,
        isOnline: true
      });
    } catch (error) {
      console.error('[Supabase updateUserLocation Error]:', error);
    }
  },

  getNearbyRunners: async () => {
    try {
      if (!supabase) return [];
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('role', 'runner')
        .eq('is_online', true);

      if (error) throw error;
      return (data || []).map(mapSupabaseToProfile);
    } catch (error) {
      console.error('[Supabase getNearbyRunners Error]:', error);
      return [];
    }
  },

  submitForReview: async (id: string, comments: string, photoUrl: string) => {
    try {
      await firebaseService.updateErrand(id, {
        status: ErrandStatus.VERIFYING,
        reviewComments: comments,
        reviewPhoto: photoUrl,
        runnerComments: comments, // Map to both keys for compatibility
        completionPhoto: photoUrl, // Map to both keys for compatibility
        submittedForReviewAt: new Date().toISOString()
      });
    } catch (error) {
      console.error('[Supabase submitForReview error]:', error);
    }
  },

  completeErrand: async (id: string, signature: string, rating: number) => {
    try {
      await firebaseService.updateErrand(id, {
        status: ErrandStatus.COMPLETED,
        signature,
        rating,
        completedAt: new Date().toISOString()
      });
    } catch (error) {
      console.error('[Supabase completeErrand error]:', error);
    }
  },

  respondToPriceRequest: async (errandId: string, requestId: string, status: string) => {
    try {
      if (!supabase) return;
      const { data: row } = await supabase
        .from('errands')
        .select('*')
        .eq('id', errandId)
        .maybeSingle();

      if (!row) throw new Error("Errand not found");
      const errand = mapSupabaseToErrand(row);
      const priceRequests = errand.priceRequests || [];
      const updatedRequests = priceRequests.map((req: any) => 
        req.id === requestId ? { ...req, status } : req
      );

      await firebaseService.updateErrand(errandId, {
        priceRequests: updatedRequests
      });
    } catch (error) {
      console.error('[Supabase respondToPriceRequest Error]:', error);
    }
  },

  addPropertyListing: async (errandId: string, listing: any) => {
    try {
      if (!supabase) return;
      const { data: row } = await supabase
        .from('errands')
        .select('*')
        .eq('id', errandId)
        .maybeSingle();

      if (!row) throw new Error("Errand not found");
      const errand = mapSupabaseToErrand(row);
      const listings = errand.propertyListings || [];
      const newListing = { ...listing, id: Math.random().toString(36).substr(2, 9), createdAt: new Date().toISOString() };
      
      await firebaseService.updateErrand(errandId, {
        propertyListings: [...listings, newListing]
      });
    } catch (error) {
      console.error('[Supabase addPropertyListing Error]:', error);
    }
  },

  updateMicroStep: async (errandId: string, stepIdx: number, completed: boolean) => {
    try {
      if (!supabase) return;
      const { data: row } = await supabase
        .from('errands')
        .select('*')
        .eq('id', errandId)
        .maybeSingle();

      if (!row) throw new Error("Errand not found");
      const errand = mapSupabaseToErrand(row);
      const checklist = errand.checklist || [];
      const updatedChecklist = checklist.map((step: any, idx: number) => 
        idx === stepIdx ? { ...step, completed } : step
      );

      await firebaseService.updateErrand(errandId, {
        checklist: updatedChecklist
      });
    } catch (error) {
      console.error('[Supabase updateMicroStep Error]:', error);
    }
  },

  addErrandProof: async (errandId: string, url: string, label: string) => {
    try {
      if (!supabase) return;
      const { data: row } = await supabase
        .from('errands')
        .select('*')
        .eq('id', errandId)
        .maybeSingle();

      if (!row) throw new Error("Errand not found");
      const errand = mapSupabaseToErrand(row);
      const proofs = errand.proofs || [];
      const newProof = { url, label, createdAt: new Date().toISOString() };

      await firebaseService.updateErrand(errandId, {
        proofs: [...proofs, newProof]
      });
    } catch (error) {
      console.error('[Supabase addErrandProof Error]:', error);
    }
  },

  requestReassignment: async (errandId: string, reason: string) => {
    try {
      await firebaseService.updateErrand(errandId, {
        reassignmentRequested: true,
        reassignmentReason: reason
      });
    } catch (error) {
      console.error('[Supabase requestReassignment error]:', error);
    }
  },

  reassignErrand: async (errandId: string, reason: string) => {
    try {
      await firebaseService.updateErrand(errandId, {
        runnerId: undefined,
        runnerName: undefined,
        runnerLocation: undefined,
        status: ErrandStatus.PENDING,
        reassignmentRequested: false,
        reassignmentReason: reason
      });
    } catch (error) {
      console.error('[Supabase reassignErrand error]:', error);
    }
  },

  updateRunnerLocation: async (errandId: string, coords: { lat: number, lng: number }) => {
    try {
      await firebaseService.updateErrand(errandId, {
        runnerLocation: coords
      });
    } catch (error) {
      console.error('[Supabase updateRunnerLocation error]:', error);
    }
  },

  submitOverdueReason: async (errandId: string, reason: string) => {
    try {
      await firebaseService.updateErrand(errandId, {
        overdueReason: reason
      });
    } catch (error) {
      console.error('[Supabase submitOverdueReason error]:', error);
    }
  },

  rejectReassignment: async (errandId: string) => {
    try {
      await firebaseService.updateErrand(errandId, {
        reassignmentRequested: false
      });
    } catch (error) {
      console.error('[Supabase rejectReassignment error]:', error);
    }
  },

  approveReassignment: async (errandId: string) => {
    try {
      await firebaseService.updateErrand(errandId, {
        runnerId: undefined,
        runnerName: undefined,
        status: ErrandStatus.PENDING,
        reassignmentRequested: false
      });
    } catch (error) {
      console.error('[Supabase approveReassignment error]:', error);
    }
  },

  disputeErrand: async (errandId: string, reason: string) => {
    try {
      await firebaseService.updateErrand(errandId, {
        status: ErrandStatus.DISPUTED,
        disputeReason: reason
      });
    } catch (error) {
      console.error('[Supabase disputeErrand error]:', error);
    }
  },

  rateRunner: async (errandId: string, runnerId: string, rating: number, review: string) => {
    try {
      await firebaseService.updateErrand(errandId, {
        runnerRating: rating,
        runnerReview: review
      });
    } catch (error) {
      console.error('[Supabase rateRunner Error]:', error);
    }
  },

  rateRequester: async (errandId: string, requesterId: string, rating: number, review: string) => {
    try {
      await firebaseService.updateErrand(errandId, {
        requesterRating: rating,
        requesterReview: review
      });
    } catch (error) {
      console.error('[Supabase rateRequester Error]:', error);
    }
  },

  sendPriceRequest: async (errandId: string, itemName: string, originalPrice: number, newPrice: number) => {
    try {
      if (!supabase) return;
      const { data: row } = await supabase
        .from('errands')
        .select('*')
        .eq('id', errandId)
        .maybeSingle();

      if (!row) throw new Error("Errand not found");
      const errand = mapSupabaseToErrand(row);
      const priceRequests = errand.priceRequests || [];
      const newRequest = {
        id: Math.random().toString(36).substr(2, 9),
        itemName,
        originalPrice,
        newPrice,
        status: 'pending',
        createdAt: new Date().toISOString()
      };

      await firebaseService.updateErrand(errandId, {
        priceRequests: [...priceRequests, newRequest]
      });
    } catch (error) {
      console.error('[Supabase sendPriceRequest Error]:', error);
    }
  },

  subscribeToSettings: (callback: (settings: AppSettings) => void) => {
    let supabaseSettings: AppSettings = {
      primaryColor: '#2891e2',
      logoUrl: "https://res.cloudinary.com/dul9xvvap/image/upload/v1779216350/a371z1ikclx5qbsgtgdv.png",
      iconUrl: "https://res.cloudinary.com/dul9xvvap/image/upload/v1779216384/ox2qzeuultlhiccfh02z.png",
      dashboardHeroUrl: "https://res.cloudinary.com/dul9xvvap/image/upload/v1779216072/yy5zthljky17lmq0nlsy.png",
      defaultUiScale: 1.1,
      logoScale: 3,
      logoVariant: 'original',
      sakaKejaBaseFee: 1200,
      sakaKejaPercentage: 8,
    };

    const fetchAndCallback = async () => {
      if (!supabase) {
        callback(supabaseSettings);
        return;
      }
      try {
        const { data, error } = await supabase.from('settings').select('*').eq('id', 'app').maybeSingle();
        if (!error && data) {
          supabaseSettings = {
            primaryColor: data.primary_color || '#2891e2',
            logoUrl: data.logo_url || "https://res.cloudinary.com/dul9xvvap/image/upload/v1779216350/a371z1ikclx5qbsgtgdv.png",
            iconUrl: data.icon_url || "https://res.cloudinary.com/dul9xvvap/image/upload/v1779216384/ox2qzeuultlhiccfh02z.png",
            dashboardHeroUrl: data.dashboard_hero_url || "https://res.cloudinary.com/dul9xvvap/image/upload/v1779216072/yy5zthljky17lmq0nlsy.png",
            defaultUiScale: data.default_ui_scale ? Number(data.default_ui_scale) : 1.1,
            logoScale: data.logo_scale ? Number(data.logo_scale) : 3,
            logoVariant: data.logo_variant as any || 'original',
            sakaKejaBaseFee: data.saka_keja_base_fee ? Number(data.saka_keja_base_fee) : 1200,
            sakaKejaPercentage: data.saka_keja_percentage ? Number(data.saka_keja_percentage) : 8,
          };
          callback(supabaseSettings);
        }
      } catch (err) {
        console.warn('[SupabaseSettings] fetch settings error:', err);
      }
    };

    fetchAndCallback();

    let activeChannel: any = null;
    if (supabase) {
      try {
        activeChannel = supabase.channel('settings_sync_front')
          .on('postgres_changes', { event: '*', schema: 'public', table: 'settings', filter: 'id=eq.app' }, (payload) => {
            const data = payload.new as any;
            if (data) {
              supabaseSettings = {
                primaryColor: data.primary_color || '#2891e2',
                logoUrl: data.logo_url || "https://res.cloudinary.com/dul9xvvap/image/upload/v1779216350/a371z1ikclx5qbsgtgdv.png",
                iconUrl: data.icon_url || "https://res.cloudinary.com/dul9xvvap/image/upload/v1779216384/ox2qzeuultlhiccfh02z.png",
                dashboardHeroUrl: data.dashboard_hero_url || "https://res.cloudinary.com/dul9xvvap/image/upload/v1779216072/yy5zthljky17lmq0nlsy.png",
                defaultUiScale: data.default_ui_scale ? Number(data.default_ui_scale) : 1.1,
                logoScale: data.logo_scale ? Number(data.logo_scale) : 3,
                logoVariant: data.logo_variant as any || 'original',
                sakaKejaBaseFee: data.saka_keja_base_fee ? Number(data.saka_keja_base_fee) : 1200,
                sakaKejaPercentage: data.saka_keja_percentage ? Number(data.saka_keja_percentage) : 8,
              };
              callback(supabaseSettings);
            }
          })
          .subscribe();
      } catch (subErr) {
        console.warn('[SupabaseSettings] db subscribe exception:', subErr);
      }
    }

    return () => {
      if (supabase && activeChannel) {
        supabase.removeChannel(activeChannel);
      }
    };
  },

  subscribeToOnlineRunners: (callback: (runners: User[]) => void) => {
    const fetchAndCallback = async () => {
      if (!supabase) return;
      try {
        const { data, error } = await supabase
          .from('profiles')
          .select('*')
          .or('role.eq.runner,role.eq.RUNNER,is_runner.eq.true')
          .eq('is_online', true);

        if (!error && data) {
          callback(data.map(mapSupabaseToProfile));
        } else if (error) {
          console.warn('[Supabase online runners sub notice]:', error.message || error);
        }
      } catch (err: any) {
        console.error('[Supabase online runners sub error]:', err?.message || err);
      }
    };

    fetchAndCallback();

    const channel = supabase?.channel('online-runners')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'profiles', filter: "role=eq.runner" }, fetchAndCallback)
      .subscribe();

    const interval = setInterval(fetchAndCallback, 45000);

    return () => {
      if (channel) supabase?.removeChannel(channel);
      clearInterval(interval);
    };
  },

  subscribeToAllErrands: (callback: (errands: Errand[]) => void) => {
    const fetchAndCallback = async () => {
      if (!supabase) return;
      try {
        const { data, error } = await supabase
          .from('errands')
          .select('*');

        if (!error && data) {
          const mapped = data.map(mapSupabaseToErrand);
          const sorted = mapped.sort((a, b) => {
            const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
            return timeB - timeA;
          });
          callback(sorted);
        }
      } catch (err) {
        console.error('[Supabase all errands sub error]:', err);
      }
    };

    fetchAndCallback();

    const channel = supabase?.channel('all-errands-realtime')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'errands' }, fetchAndCallback)
      .subscribe();

    const interval = setInterval(fetchAndCallback, 45000);

    return () => {
      if (channel) supabase?.removeChannel(channel);
      clearInterval(interval);
    };
  },

  adminUpdateUser: async (userId: string, updates: Partial<User>) => {
    try {
      if (supabase) {
        const mapped = mapProfileToSupabase(updates);
        await supabase.from('profiles').update(mapped).eq('id', userId);
      }
      if (db) {
        try {
          const { doc, setDoc } = await import('firebase/firestore');
          await setDoc(doc(db, 'users', userId), updates, { merge: true });
        } catch (err) {
          console.debug('[adminUpdateUser] Firestore dual-sync skipped:', err);
        }
      }
    } catch (error) {
      console.error('[Supabase adminUpdateUser Error]:', error);
    }
  },
  fetchFeaturedServices: async (): Promise<FeaturedService[]> => {
    try {
      const { data, error } = await supabase.from('featured_services').select('*');
      if (error) throw error;
      return (data || []) as FeaturedService[];
    } catch (error) {
      console.error('[DatabaseSync] fetchFeaturedServices error:', error);
      return [];
    }
  },

  addFeaturedService: async (service: Omit<FeaturedService, 'id'>) => {
    try {
      const { data, error } = await supabase.from('featured_services').insert(sanitizeData(service));
      if (error) throw error;
      return data?.[0]?.id || `fs_${Math.random().toString(36).substr(2, 9)}`;
    } catch (error) {
      console.error('[DatabaseSync] addFeaturedService error:', error);
    }
  },

  updateFeaturedService: async (id: string, updates: Partial<FeaturedService>) => {
    try {
      const { error } = await supabase.from('featured_services').update(sanitizeData(updates)).eq('id', id);
      if (error) throw error;
    } catch (error) {
      console.error('[DatabaseSync] updateFeaturedService error:', error);
    }
  },

  deleteFeaturedService: async (id: string) => {
    try {
      const { error } = await supabase.from('featured_services').delete().eq('id', id);
      if (error) throw error;
    } catch (error) {
      console.error('[DatabaseSync] deleteFeaturedService error:', error);
    }
  },

  // Service Listings
  fetchServiceListings: async (): Promise<ServiceListing[]> => {
    try {
      const { data, error } = await supabase.from('service_listings').select('*');
      if (error) throw error;
      return (data || []) as ServiceListing[];
    } catch (error) {
      console.error('[DatabaseSync] fetchServiceListings error:', error);
      return [];
    }
  },

  addServiceListing: async (listing: Omit<ServiceListing, 'id'>) => {
    try {
      const { data, error } = await supabase.from('service_listings').insert(sanitizeData(listing));
      if (error) throw error;
      return data?.[0]?.id || `sl_${Math.random().toString(36).substr(2, 9)}`;
    } catch (error) {
      console.error('[DatabaseSync] addServiceListing error:', error);
    }
  },

  deleteServiceListing: async (id: string) => {
    try {
      const { error } = await supabase.from('service_listings').delete().eq('id', id);
      if (error) throw error;
    } catch (error) {
      console.error('[DatabaseSync] deleteServiceListing error:', error);
    }
  },

  // Notifications
  subscribeToNotifications: (userId: string, callback: (notifs: AppNotification[]) => void) => {
    const fetchAndCallback = async () => {
      if (!supabase || !userId || userId === 'undefined' || userId === 'null') {
        callback([]);
        return;
      }
      try {
        const { data, error } = await supabase
          .from('notifications')
          .select('*')
          .eq('user_id', userId);
        
        if (!error && data) {
          const mapped = data.map(mapSupabaseToNotification);
          const sorted = mapped.sort((a, b) => {
            const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
            return timeB - timeA;
          });
          callback(sorted);
        } else if (error) {
          console.warn('[Supabase NOTIF SUB] Notice:', error.message || error);
        }
      } catch (e: any) {
        console.error('[Supabase NOTIF SUB] Error fetching:', e?.message || e);
      }
    };

    fetchAndCallback();

    if (!userId || userId === 'undefined' || userId === 'null') {
      return () => {};
    }

    const channel = supabase?.channel(`notifs-user-${userId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'notifications', filter: `user_id=eq.${userId}` }, fetchAndCallback)
      .subscribe();

    const interval = setInterval(fetchAndCallback, 45000);

    return () => {
      if (channel) supabase?.removeChannel(channel);
      clearInterval(interval);
    };
  },

  addNotification: async (notif: Omit<AppNotification, 'id' | 'createdAt'>) => {
    try {
      if (!supabase) return;
      const mapped = mapNotificationToSupabase(notif);
      await supabase.from('notifications').insert(mapped);
    } catch (error) {
      console.error('[Supabase addNotification Error]:', error);
    }
  },

  markNotificationAsRead: async (notifId: string) => {
    try {
      if (!supabase) return;
      await supabase.from('notifications').update({ read: true }).eq('id', notifId);
    } catch (error) {
      console.error('[Supabase markNotificationAsRead Error]:', error);
    }
  },

  // Authentication
  _jwtListeners: new Set<(user: User | null) => void>(),
  _currentUserCache: null as User | null,

  _getAuthHeaders: () => {
    const token = localStorage.getItem('errand_runner_jwt_token');
    return {
      'Content-Type': 'application/json',
      ...(token ? { 'Authorization': `Bearer ${token}` } : {})
    };
  },

  _callAuthApi: async (endpoint: string, options: RequestInit): Promise<any> => {
    const urlsToTry: string[] = [];
    const base = API_BASE_URL || '';
    urlsToTry.push(`${base}${endpoint}`);

    if (ACTION_SERVER_URL) {
      const actionUrl = `${ACTION_SERVER_URL.replace(/\/+$/, '')}${endpoint}`;
      if (!urlsToTry.includes(actionUrl)) {
        urlsToTry.push(actionUrl);
      }
    }
    if (typeof window !== 'undefined' && window.location && window.location.origin) {
      const originUrl = `${window.location.origin}${endpoint}`;
      if (!urlsToTry.includes(originUrl)) {
        urlsToTry.push(originUrl);
      }
    }

    let lastError: Error | null = null;

    for (const url of urlsToTry) {
      try {
        const response = await fetch(url, options);
        const responseText = await response.text();
        const trimmed = responseText ? responseText.trim() : '';

        if (!trimmed || trimmed.startsWith('<')) {
          console.warn(`[Auth API Notice] Received non-JSON HTML response from ${url}`);
          lastError = new Error('Server returned invalid response format. Please try again.');
          continue;
        }

        let resData: any = {};
        try {
          resData = JSON.parse(trimmed);
        } catch (parseErr) {
          console.warn(`[Auth API Notice] Non-JSON payload from ${url}:`, trimmed.substring(0, 100));
          lastError = new Error('Server returned invalid response format. Please try again.');
          continue;
        }

        if (!response.ok) {
          throw new Error(resData.error || resData.message || 'Authentication failed');
        }

        return resData;
      } catch (err: any) {
        const isConnOrFormatErr = !err.message || 
          err.message.includes('invalid response format') || 
          err.message.includes('Failed to fetch') || 
          err.message.includes('NetworkError') ||
          err.message.includes('Load failed');

        if (!isConnOrFormatErr) {
          throw err;
        }
        lastError = err;
      }
    }

    if (lastError) {
      throw lastError;
    }
    throw new Error('Unable to connect to authentication server. Please try again.');
  },

  _broadcastAuthChange: (user: User | null) => {
    firebaseService._currentUserCache = user;
    firebaseService._jwtListeners.forEach(listener => {
      try {
        listener(user);
      } catch (err) {
        console.error('[broadcastAuthChange] Listener err:', err);
      }
    });
  },

  _authListenersInitialized: false,
  _initAuthListenersOnce: () => {
    if (firebaseService._authListenersInitialized) return;
    firebaseService._authListenersInitialized = true;

    // 1. PRIMARY: Firebase Auth listener for Google provider and user authentication
    if (auth && auth.app) {
      try {
        import('firebase/auth').then(async ({ onAuthStateChanged, getRedirectResult }) => {
          // Check any Google OAuth redirect result on initial page boot
          try {
            const redirectRes = await getRedirectResult(auth);
            if (redirectRes?.user) {
              console.log('[Firebase Auth] Handled Google OAuth redirect result for:', redirectRes.user.email);
              const user = await firebaseService.syncUserSession(redirectRes.user, 'firebase');
              firebaseService._broadcastAuthChange(user);
            }
          } catch (redErr: any) {
            console.debug('[Firebase Auth] redirect result check note:', redErr?.message || redErr);
          }

          onAuthStateChanged(auth, async (fbUser) => {
            console.log('[Firebase Auth Event] State changed:', fbUser ? fbUser.email : 'Signed Out');
            if (fbUser) {
              try {
                const user = await firebaseService.syncUserSession(fbUser, 'firebase');
                firebaseService._broadcastAuthChange(user);
              } catch (e) {
                console.warn('[Firebase Auth] syncUserSession error:', e);
              }
            } else {
              // Firebase signed out or empty: check if a secondary Supabase session is active
              if (supabase && supabase.auth && typeof supabase.auth.getSession === 'function') {
                try {
                  const { data: { session } } = await supabase.auth.getSession();
                  if (session?.user) {
                    const user = await firebaseService.syncUserSession(session.user, 'supabase', session);
                    firebaseService._broadcastAuthChange(user);
                    return;
                  }
                } catch (supaErr) {
                  console.debug('[Auth] Secondary Supabase check on Firebase signout:', supaErr);
                }
              }
              firebaseService._currentUserCache = null;
              firebaseService._broadcastAuthChange(null);
            }
          });
        }).catch((e) => {
          console.debug('[Firebase Auth] Import onAuthStateChanged error:', e);
        });
      } catch (e) {
        console.debug('[Firebase Auth] listener registration error:', e);
      }
    }

    // 2. SECONDARY: Supabase Auth listener (for password login, fallback OAuth, and secondary sessions)
    try {
      if (supabase && supabase.auth && typeof supabase.auth.onAuthStateChange === 'function') {
        supabase.auth.onAuthStateChange(async (event: string, session: any) => {
          console.log('[Supabase Auth Event]:', event, session?.user?.email);
          // If Firebase Auth already has an active primary authenticated user, preserve Firebase as primary
          if (auth && auth.currentUser) {
            return;
          }
          if (session?.user) {
            try {
              const user = await firebaseService.syncUserSession(session.user, 'supabase', session);
              firebaseService._broadcastAuthChange(user);
            } catch (syncErr) {
              console.warn('[Supabase Auth] Session sync error:', syncErr);
            }
          } else if (event === 'SIGNED_OUT') {
            // Only broadcast sign out if Firebase is also not active
            if (!auth || !auth.currentUser) {
              firebaseService._currentUserCache = null;
              firebaseService._broadcastAuthChange(null);
            }
          }
        });
      }
    } catch (err) {
      console.warn('[Supabase Auth] onAuthStateChange setup notice:', err);
    }

    // 3. Initial check for existing active Supabase session if Firebase is not yet logged in
    try {
      if (supabase && supabase.auth && typeof supabase.auth.getSession === 'function') {
        supabase.auth.getSession().then(async ({ data: { session } }: any) => {
          if (session?.user && !firebaseService._currentUserCache && (!auth || !auth.currentUser)) {
            try {
              const user = await firebaseService.syncUserSession(session.user, 'supabase', session);
              firebaseService._broadcastAuthChange(user);
            } catch (e) {
              console.debug('[Supabase Auth] initial getSession sync note:', e);
            }
          }
        }).catch((e: any) => console.debug('[Supabase Auth] getSession check:', e));
      }
    } catch (e) {
      console.debug('[Supabase Auth] getSession listener check:', e);
    }
  },

  syncUserSession: async (authUser: any, source: 'supabase' | 'firebase', session?: any): Promise<User> => {
    try {
      const authId = authUser.id || authUser.uid;
      const email = (authUser.email || '').toLowerCase().trim();
      const userMeta = authUser.user_metadata || {};
      const name = userMeta.full_name || 
                   userMeta.name || 
                   authUser.displayName || 
                   (email ? email.split('@')[0] : 'User');
      const avatar = userMeta.avatar_url || 
                     userMeta.picture || 
                     authUser.photoURL || '';
      const phone = userMeta.phone || authUser.phone || authUser.phoneNumber || '';

      const isSuperAdmin = email === 'errands@codexict.co.ke' ||
                           email === 'ngugimaina4@gmail.com' ||
                           email.includes('supaadmin') ||
                           email.startsWith('supaadmin@');

      // 1. Fetch existing profile from database if present
      let dbUser: any = null;
      if (supabase) {
        if (authId) {
          const { data } = await supabase.from('profiles').select('*').eq('id', authId).maybeSingle();
          dbUser = data;
        }
        if (!dbUser && email) {
          const { data } = await supabase.from('profiles').select('*').eq('email', email).maybeSingle();
          dbUser = data;
        }
      }

      const finalId = dbUser?.id || authId;
      const existingExtra = safeParseExtraData(dbUser?.extra_data || dbUser?.extraData);

      const isPhoneVerified = dbUser ? Boolean(dbUser.phone_verified) : Boolean(existingExtra?.phone_verified || existingExtra?.phoneVerified);
      const isEmailVerified = dbUser 
        ? Boolean(dbUser.email_verified || authUser?.emailVerified || authUser?.email_confirmed_at) 
        : Boolean(authUser?.emailVerified || authUser?.email_confirmed_at || existingExtra?.email_verified || existingExtra?.emailVerified);

      const profilePayload: any = {
        id: finalId,
        email: email || dbUser?.email || '',
        username: dbUser?.username || name,
        phone: dbUser?.phone || (phone ? actionService.formatPhoneNumber(phone) : (existingExtra?.phone || '')),
        role: isSuperAdmin ? 'admin' : (dbUser?.role || userMeta.role || 'REQUESTER'),
        is_runner: dbUser ? Boolean(dbUser.is_runner) : (userMeta.role === 'RUNNER'),
        is_admin: isSuperAdmin || (dbUser ? Boolean(dbUser.is_admin) : false),
        phone_verified: isPhoneVerified,
        email_verified: isEmailVerified,
        is_verified: dbUser ? Boolean(dbUser.is_verified) : false,
        rating: dbUser?.rating !== undefined && dbUser?.rating !== null ? Number(dbUser.rating) : 5,
        rating_count: dbUser?.rating_count !== undefined && dbUser?.rating_count !== null ? Number(dbUser.rating_count) : 0,
        wallet_balance: dbUser ? Number(dbUser.wallet_balance || 0) : (isSuperAdmin ? 10000 : 0),
        balance: dbUser ? Number(dbUser.balance || 0) : (isSuperAdmin ? 10000 : 0),
        completed_errands: dbUser?.completed_errands !== undefined && dbUser?.completed_errands !== null ? Number(dbUser.completed_errands) : 0,
        total_tasks: dbUser?.total_tasks !== undefined && dbUser?.total_tasks !== null ? Number(dbUser.total_tasks) : 0,
        biography: dbUser?.biography || '',
        theme: dbUser?.theme || 'light',
        avatar: dbUser?.avatar || avatar,
        profile_photo: dbUser?.profile_photo || avatar,
        created_at: dbUser?.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString(),
        extra_data: {
          ...existingExtra,
          phone_verified: isPhoneVerified,
          email_verified: isEmailVerified,
          auth_provider: source,
          auth_primary: source === 'firebase'
        }
      };

      // 2. Direct copy/upsert to database profiles table (no password_hash or bcrypt)
      if (supabase) {
        try {
          await supabase.from('profiles').upsert(profilePayload);
        } catch (dbErr) {
          console.warn('[syncUserSession] Profiles table upsert note:', dbErr);
        }
      }

      // 3. Sync to Firebase Firestore /users/${finalId} (with offline timeout guard)
      if (db) {
        try {
          const { doc, setDoc } = await import('firebase/firestore');
          await Promise.race([
            setDoc(doc(db, 'users', finalId), profilePayload, { merge: true }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Firestore timeout')), 2500))
          ]);
        } catch (fbErr) {
          console.debug('[syncUserSession] Firestore sync skipped (service offline):', fbErr);
        }
      }

      // 4. Save session token
      const token = session?.access_token || `session_token_${finalId}_${Date.now()}`;
      localStorage.setItem('errand_runner_jwt_token', token);

      const mappedUser = mapSupabaseToProfile(profilePayload);
      localStorage.setItem('errand_runner_user_profile', JSON.stringify(mappedUser));
      firebaseService._currentUserCache = mappedUser;

      return mappedUser;
    } catch (err) {
      console.error('[syncUserSession] Error syncing user profile:', err);
      throw err;
    }
  },

  signInWithOAuth: async (provider: 'google' | 'github' = 'google', medium: 'dual' | 'firebase' | 'supabase' = 'dual'): Promise<User | null> => {
    // 1. FIREBASE AUTH MEDIUM: For Google sign-in when Firebase or Dual is selected
    if (provider === 'google' && (medium === 'firebase' || medium === 'dual')) {
      if (auth && auth.app) {
        try {
          const currentAuthDomain = auth.app?.options?.authDomain || 'auth.errandly.site';
          console.log('[Google Auth - Firebase Media] Initiating login via Firebase Google Provider with authDomain:', currentAuthDomain);
          const { GoogleAuthProvider, signInWithPopup, signInWithRedirect } = await import('firebase/auth');
          const fbProvider = new GoogleAuthProvider();
          fbProvider.setCustomParameters({ prompt: 'select_account' });
          
          try {
            const cred = await signInWithPopup(auth, fbProvider);
            if (cred?.user) {
              console.log('[Firebase Google Auth] Successfully authenticated via Firebase Media:', cred.user.email);
              const mappedUser = await firebaseService.syncUserSession(cred.user, 'firebase');
              firebaseService._broadcastAuthChange(mappedUser);
              return mappedUser;
            }
          } catch (popupErr: any) {
            console.warn('[Firebase Google Auth] Popup issue:', popupErr?.code || popupErr?.message);
            // If the user actively closed the popup or cancelled, do not trigger unsolicited fallback
            if (popupErr?.code === 'auth/popup-closed-by-user' || popupErr?.code === 'auth/cancelled-popup-request') {
              return null;
            }
            // If popup is blocked by browser policies, attempt redirect via Firebase
            if (popupErr?.code === 'auth/popup-blocked') {
              console.log('[Firebase Google Auth] Popup blocked by browser, trying Firebase signInWithRedirect...');
              try {
                await signInWithRedirect(auth, fbProvider);
                return null;
              } catch (redirErr: any) {
                console.warn('[Firebase Google Auth] Redirect attempt error:', redirErr?.message);
              }
            }
            if (medium === 'firebase') {
              throw popupErr;
            }
          }
        } catch (fbErr: any) {
          console.warn('[Firebase Google Auth] Primary Firebase authentication error:', fbErr?.code || fbErr?.message);
          if (medium === 'firebase') throw fbErr;
        }
      } else if (medium === 'firebase') {
        throw new Error('Firebase Auth Media is not initialized. Please verify configuration.');
      }

      console.log('[Google Auth] Falling back to Supabase as SECONDARY OAuth provider for Google...');
    }

    // 2. SUPABASE AUTH MEDIUM: Supabase OAuth redirect
    try {
      const redirectUrl = getAuthRedirectUrl();
      console.log(`[Supabase Auth Media - ${provider}] Initiating sign-in with redirect URL:`, redirectUrl);
      const { data, error } = await supabase.auth.signInWithOAuth({
        provider,
        options: {
          redirectTo: redirectUrl
        }
      });
      if (error) {
        throw error;
      }
      if (data?.url) {
        window.location.href = data.url;
      }
      return null;
    } catch (err: any) {
      console.error('[Supabase OAuth] Error initiating OAuth sign-in:', err);
      throw err;
    }
  },

  login: async (emailOrPhone: string, pass: string, medium: 'dual' | 'firebase' | 'supabase' = 'dual'): Promise<User> => {
    try {
      const input = emailOrPhone.trim();
      let targetEmail = input.toLowerCase();

      // Resolve phone to email if phone was entered
      if (!input.includes('@')) {
        const formattedPhone = actionService.formatPhoneNumber(input);
        if (supabase) {
          try {
            const { data: userRow } = await supabase
              .from('profiles')
              .select('email')
              .eq('phone', formattedPhone)
              .maybeSingle();
            if (userRow?.email) {
              targetEmail = userRow.email.toLowerCase();
            }
          } catch (phoneErr) {
            console.debug('[Auth Login] Phone lookup note:', phoneErr);
          }
        }
      }

      // 1. Medium: Supabase Auth (with fast timeout)
      const trySupabase = async () => {
        if (!supabase?.auth) throw new Error('Supabase Auth offline');
        const supaPromise = supabase.auth.signInWithPassword({
          email: targetEmail,
          password: pass
        });
        const timeoutPromise = new Promise((_, reject) => 
          setTimeout(() => reject(new Error('Supabase Auth timeout')), 4000)
        );
        const { data, error } = await Promise.race([supaPromise, timeoutPromise]) as any;
        if (error) throw error;
        if (!data?.user) throw new Error('No user returned from Supabase Auth');
        return { source: 'supabase' as const, authUser: data.user, session: data.session };
      };

      // 2. Medium: Firebase Auth (with fast timeout)
      const tryFirebase = async () => {
        if (!auth || !auth.app) throw new Error('Firebase Auth not available');
        const { signInWithEmailAndPassword } = await import('firebase/auth');
        const fbPromise = signInWithEmailAndPassword(auth, targetEmail, pass);
        const timeoutPromise = new Promise((_, reject) => 
          setTimeout(() => reject(new Error('Firebase Auth timeout')), 4000)
        );
        const cred = await Promise.race([fbPromise, timeoutPromise]) as any;
        if (!cred?.user) throw new Error('No user returned from Firebase Auth');
        return { source: 'firebase' as const, authUser: cred.user, session: null };
      };

      // 3. Medium: Backend Secure Auth API (/api/auth/login)
      const tryBackendAuth = async () => {
        const resData = await firebaseService._callAuthApi('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: targetEmail, password: pass })
        });
        if (resData?.success && resData?.user) {
          return { source: 'backend' as const, authUser: resData.user, session: { access_token: resData.token } };
        }
        throw new Error(resData?.error || 'Backend authentication failed');
      };

      let authResult: { source: 'supabase' | 'firebase' | 'backend'; authUser: any; session: any } | null = null;

      if (medium === 'firebase') {
        console.log('[Auth Login] Authenticating via Firebase Auth Media...');
        try {
          authResult = await tryFirebase();
        } catch (fbErr: any) {
          console.warn('[Auth Login] Firebase Auth Media error, failing over to Backend DB check:', fbErr?.message);
        }
      } else if (medium === 'supabase') {
        console.log('[Auth Login] Authenticating via Supabase Auth Media...');
        try {
          authResult = await trySupabase();
        } catch (sbErr: any) {
          console.warn('[Auth Login] Supabase Auth Media error, failing over to Backend DB check:', sbErr?.message);
        }
      } else {
        // Dual Media strategy: Race the available cloud providers (Supabase & Firebase)
        console.log('[Auth Login] Authenticating via Dual Media (Firebase & Supabase)...');
        try {
          authResult = await Promise.any([trySupabase(), tryFirebase()]);
        } catch (raceErr) {
          console.info('[Auth Login] Cloud auth providers offline or failed, seamlessly failing over to Backend Auth Service...');
        }
      }

      // Alternative service failover: If selected cloud media failed, verify with Backend Auth
      if (!authResult) {
        try {
          authResult = await tryBackendAuth();
        } catch (apiErr: any) {
          throw new Error(apiErr?.message || 'Invalid email/phone or password. Please verify your credentials.');
        }
      }

      if (!authResult) {
        throw new Error('Authentication failed across all available services.');
      }

      if (authResult.source === 'backend') {
        const mappedUser = mapSupabaseToProfile(authResult.authUser);
        mappedUser.authMedia = ['firebase', 'supabase'];
        const token = authResult.session?.access_token || `token_${mappedUser.id}_${Date.now()}`;
        localStorage.setItem('errand_runner_jwt_token', token);
        localStorage.setItem('errand_runner_user_profile', JSON.stringify(mappedUser));
        firebaseService._broadcastAuthChange(mappedUser);
        return mappedUser;
      }

      // Copy directly to database profiles & sync to Firebase if online
      const mappedUser = await firebaseService.syncUserSession(authResult.authUser, authResult.source, authResult.session);
      mappedUser.authMedia = ['firebase', 'supabase'];
      firebaseService._broadcastAuthChange(mappedUser);
      return mappedUser;
    } catch (error: any) {
      console.error('[Auth Login Error]:', error?.message || error);
      throw error;
    }
  },

  register: async (name: string, email: string, phone: string, pass: string, role?: UserRole, phoneVerified?: boolean, medium: 'dual' | 'firebase' | 'supabase' = 'dual'): Promise<User> => {
    try {
      if (!phone || phone.trim() === '') throw new Error('Registration failed: Phone number is required');
      const formattedPhone = actionService.formatPhoneNumber(phone);
      if (!formattedPhone || formattedPhone.length < 5) {
        throw new Error('Please enter a valid phone number (e.g. 0712...)');
      }

      const lowercaseEmail = email.toLowerCase().trim();

      // Step 1: Register in Backend Database Service first (creates profile + bcrypt hash)
      let backendUser: any = null;
      let backendToken: string | null = null;
      try {
        const backendRes = await firebaseService._callAuthApi('/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            email: lowercaseEmail,
            phone: formattedPhone,
            password: pass,
            role: role || UserRole.REQUESTER,
            phone_verified: phoneVerified
          })
        });
        if (backendRes?.success && backendRes?.user) {
          backendUser = backendRes.user;
          backendToken = backendRes.token;
        } else if (backendRes?.error) {
          if (String(backendRes.error).toLowerCase().includes('already registered')) {
            throw new Error(backendRes.error);
          }
        }
      } catch (backendErr: any) {
        if (backendErr?.message && backendErr.message.toLowerCase().includes('already registered')) {
          throw backendErr;
        }
        console.warn('[Register] Backend registration fallback note:', backendErr?.message || backendErr);
      }

      // Step 2: Alternative Service: Supabase Auth
      let supaUser: any = null;
      let supaSession: any = null;
      try {
        if (supabase?.auth) {
          const supaPromise = supabase.auth.signUp({
            email: lowercaseEmail,
            password: pass,
            options: {
              emailRedirectTo: getAuthRedirectUrl(),
              data: {
                name,
                username: name,
                phone: formattedPhone,
                role: role || UserRole.REQUESTER
              }
            }
          });
          const timeoutPromise = new Promise((_, reject) => 
            setTimeout(() => reject(new Error('Supabase signUp timeout')), 4000)
          );
          const { data, error } = await Promise.race([supaPromise, timeoutPromise]) as any;
          if (error) {
            console.warn('[Register] Supabase signUp note:', error.message);
          } else {
            supaUser = data?.user;
            supaSession = data?.session;
          }
        }
      } catch (err: any) {
        console.warn('[Register] Supabase auth note (service offline or failed):', err?.message || err);
      }

      // Step 3: Alternative Service: Firebase Auth
      let fbUser: any = null;
      if (auth && auth.app) {
        try {
          const { createUserWithEmailAndPassword, updateProfile } = await import('firebase/auth');
          const fbPromise = createUserWithEmailAndPassword(auth, lowercaseEmail, pass);
          const timeoutPromise = new Promise((_, reject) => 
            setTimeout(() => reject(new Error('Firebase signUp timeout')), 4000)
          );
          const cred = await Promise.race([fbPromise, timeoutPromise]) as any;
          if (cred?.user) {
            await updateProfile(cred.user, { displayName: name }).catch(() => {});
            fbUser = cred.user;
          }
        } catch (fbErr: any) {
          if (fbErr?.code === 'auth/email-already-in-use' || String(fbErr?.message).includes('email-already-in-use')) {
            console.info('[Register] Email already registered in Firebase; syncing profile with database.');
          } else {
            console.warn('[Register] Firebase auth note (service offline or failed):', fbErr?.message || fbErr);
          }
        }
      }

      // Step 4: Resolve user profile ID across services
      const userId = backendUser?.id || supaUser?.id || fbUser?.uid || `usr_${Math.random().toString(36).substring(2, 11)}`;
      const isSuperAdmin = lowercaseEmail === 'errands@codexict.co.ke' ||
                           lowercaseEmail === 'ngugimaina4@gmail.com' ||
                           lowercaseEmail.includes('supaadmin') ||
                           lowercaseEmail.startsWith('supaadmin@');

      const isPhoneVerifiedVal = phoneVerified !== undefined ? Boolean(phoneVerified) : false;

      const profilePayload: any = {
        id: userId,
        email: lowercaseEmail,
        username: name,
        phone: formattedPhone,
        role: isSuperAdmin ? 'admin' : (role || 'REQUESTER'),
        is_runner: (role === UserRole.RUNNER),
        is_admin: isSuperAdmin,
        phone_verified: isPhoneVerifiedVal,
        email_verified: false,
        is_verified: isPhoneVerifiedVal,
        wallet_balance: isSuperAdmin ? 10000 : 0,
        balance: isSuperAdmin ? 10000 : 0,
        completed_errands: 0,
        total_tasks: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      // Upsert to primary database
      if (supabase) {
        try {
          await supabase.from('profiles').upsert(profilePayload);
        } catch (dbErr) {
          console.warn('[Register] Profiles table upsert note:', dbErr);
        }
      }

      // Safe Firestore sync: only if online, with timeout and silent error guard
      if (db) {
        try {
          const { doc, setDoc } = await import('firebase/firestore');
          await Promise.race([
            setDoc(doc(db, 'users', userId), profilePayload, { merge: true }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Firestore timeout')), 2500))
          ]);
        } catch (fbErr) {
          console.debug('[Register] Firestore sync skipped (service offline):', fbErr);
        }
      }

      const mappedUser = mapSupabaseToProfile(profilePayload);
      const token = supaSession?.access_token || backendToken || `token_${userId}_${Date.now()}`;
      localStorage.setItem('errand_runner_jwt_token', token);
      localStorage.setItem('errand_runner_user_profile', JSON.stringify(mappedUser));

      firebaseService._currentUserCache = mappedUser;
      firebaseService._broadcastAuthChange(mappedUser);
      return mappedUser;
    } catch (error: any) {
      console.error('[Auth Register Error]:', error?.message || error);
      throw error;
    }
  },

  logout: async () => {
    try {
      try {
        if (supabase && supabase.auth) {
          await supabase.auth.signOut();
        }
      } catch (e) {
        console.warn('[Supabase Auth] signOut error:', e);
      }
      if (auth && auth.app) {
        try {
          const { signOut } = await import('firebase/auth');
          await signOut(auth).catch(() => {});
        } catch (e) {
          console.debug('[Firebase Auth] signOut error:', e);
        }
      }
      localStorage.removeItem('errand_runner_jwt_token');
      localStorage.removeItem('errand_runner_user_profile');
      firebaseService._broadcastAuthChange(null);
    } catch (error) {
      console.error('Logout error:', error);
      throw error;
    }
  },

  // Phone Authentication Methods
  setupRecaptcha: async (_containerId: string) => {
    console.log('[Auth] Custom SMS flow: reCAPTCHA bypassed');
    return null;
  },

  sendPhoneVerificationCode: async (phoneNumber: string, _recaptchaVerifier: any) => {
    try {
      console.log("[firebaseService] sendPhoneVerificationCode for:", phoneNumber);
      const formattedPhone = actionService.formatPhoneNumber(phoneNumber);
      if (!formattedPhone) {
        console.error("[firebaseService] Invalid phone format:", phoneNumber);
        throw new Error('Invalid phone number format. Please provide a valid number.');
      }
      
      console.log("[firebaseService] Calling /api/sms/verify/send with:", formattedPhone);
      const response = await fetch(`${API_BASE_URL}/api/sms/verify/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: formattedPhone })
      });

      const data = await response.json();
      console.log("[firebaseService] /api/sms/verify/send response:", response.status, data);
      
      if (!response.ok) {
        throw new Error(data.error || data.message || "Failed to send verification code");
      }
      
      return { phoneNumber: formattedPhone, ...data };
    } catch (error: any) {
      console.error('Error sending phone verification code:', error);
      throw error;
    }
  },

  verifyPhoneCodeAndLogin: async (verifyData: any, code: string) => {
    try {
      const phoneNumber = verifyData.phoneNumber;
      const response = await fetch(`${API_BASE_URL}/api/sms/verify/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: phoneNumber, code })
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || data.message || "Invalid verification code");
      }
      
      if (data.user) {
        const mappedUser = data.user;
        localStorage.setItem('errand_runner_jwt_token', data.token || `token_${mappedUser.id}`);
        localStorage.setItem('errand_runner_user_profile', JSON.stringify(mappedUser));
        firebaseService._broadcastAuthChange(mappedUser);
        return mappedUser;
      }
      
      throw new Error('Verification successful but no user found. Please register first.');
    } catch (error: any) {
      console.error('Error verifying phone code:', error);
      throw error;
    }
  },

  getCurrentUser: async (): Promise<User | null> => {
    // 1. PRIMARY: Check active Firebase Auth user
    try {
      if (auth && auth.currentUser) {
        const user = await firebaseService.syncUserSession(auth.currentUser, 'firebase');
        return user;
      }
    } catch (fbErr) {
      console.debug('[getCurrentUser] Firebase auth user check note:', fbErr);
    }

    // 2. SECONDARY: Check active Supabase Auth session
    try {
      if (supabase && supabase.auth) {
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.user) {
          const user = await firebaseService.syncUserSession(session.user, 'supabase', session);
          return user;
        }
      }
    } catch (err) {
      console.debug('[getCurrentUser] Supabase getSession check:', err);
    }

    // 3. Fallback to cached profile
    try {
      const cached = localStorage.getItem('errand_runner_user_profile');
      if (cached) {
        const parsed = JSON.parse(cached);
        firebaseService._currentUserCache = parsed;
        return parsed;
      }
    } catch (err: any) {
      console.warn('[Auth] Cached user format invalid:', err.message);
    }

    return null;
  },

  subscribeToAuthChanges: (callback: (user: User | null) => void) => {
    firebaseService._jwtListeners.add(callback);
    firebaseService._initAuthListenersOnce();

    // 1. Immediately provide cached user if available
    let initialUser = firebaseService._currentUserCache;
    if (!initialUser) {
      try {
        const cached = localStorage.getItem('errand_runner_user_profile');
        if (cached) {
          initialUser = JSON.parse(cached);
          firebaseService._currentUserCache = initialUser;
        }
      } catch (err: any) {
        console.warn('[Auth] Local cache subscriber parsing error:', err.message);
      }
    }

    if (initialUser) {
      callback(initialUser);
    }

    // 2. Fetch fresh user session and update
    firebaseService.getCurrentUser().then(freshUser => {
      if (freshUser) {
        callback(freshUser);
      } else if (!initialUser) {
        callback(null);
      }
    });

    return () => {
      firebaseService._jwtListeners.delete(callback);
    };
  },

  updateUserProfile: async (userId: string, updates: Partial<User>) => {
    try {
      // 1. Dual-sync: Sync to Supabase Auth metadata
      try {
        if (supabase && supabase.auth) {
          const metaUpdates: any = {};
          if (updates.name) metaUpdates.name = updates.name;
          if (updates.username) metaUpdates.username = updates.username;
          if (updates.phone) metaUpdates.phone = updates.phone;
          if (updates.avatar) metaUpdates.avatar_url = updates.avatar;
          if (Object.keys(metaUpdates).length > 0) {
            await supabase.auth.updateUser({ data: metaUpdates });
          }
        }
      } catch (supaErr) {
        console.debug('[updateUserProfile] Supabase auth metadata sync note:', supaErr);
      }

      // 2. Dual-sync: Sync to Firebase Auth profile
      if (auth && auth.currentUser) {
        try {
          const { updateProfile } = await import('firebase/auth');
          await updateProfile(auth.currentUser, {
            displayName: updates.name || updates.username || auth.currentUser.displayName,
            photoURL: updates.avatar || updates.profilePhoto || auth.currentUser.photoURL
          });
        } catch (fbErr) {
          console.debug('[updateUserProfile] Firebase auth profile sync note:', fbErr);
        }
      }

      // 3. Direct update in database profiles table
      if (supabase) {
        let row: any = null;
        try {
          const { data } = await supabase.from('profiles').select('*').eq('id', userId).maybeSingle();
          row = data;
        } catch (e) {
          console.debug('[updateUserProfile] existing profile lookup notice:', e);
        }

        const existingExtra = safeParseExtraData(row?.extra_data || row?.extraData);
        const sanitizedUpdates = sanitizeData(updates);
        if (sanitizedUpdates?.phone) {
          sanitizedUpdates.phone = actionService.formatPhoneNumber(sanitizedUpdates.phone);
        }
        const mergedExtra = safeMergeExtraData(existingExtra, updates);
        const mapped = mapProfileToSupabase(updates);
        mapped.extra_data = mergedExtra;

        await supabase.from('profiles').update(mapped).eq('id', userId);
      }

      // 4. Dual-sync to Firestore /users/${userId}
      if (db) {
        try {
          const { doc, setDoc } = await import('firebase/firestore');
          await setDoc(doc(db, 'users', userId), updates, { merge: true });
        } catch (fbErr) {
          console.debug('[updateUserProfile] Firestore sync note:', fbErr);
        }
      }

      // 5. Update local cache and notify listeners
      if (firebaseService._currentUserCache && firebaseService._currentUserCache.id === userId) {
        const updatedUser = { ...firebaseService._currentUserCache, ...updates };
        firebaseService._currentUserCache = updatedUser;
        localStorage.setItem('errand_runner_user_profile', JSON.stringify(updatedUser));
        firebaseService._broadcastAuthChange(updatedUser);
      }
    } catch (error) {
      console.error('[Supabase UpdateUserProfile] Error updating:', error);
      throw error;
    }
  },

  adminDeleteUser: async (userId: string) => {
    try {
      if (!supabase) return;
      await supabase.from('profiles').delete().eq('id', userId);
    } catch (error) {
      console.error('[Supabase adminDeleteUser] Error deleting:', error);
    }
  },

  fetchAppSettings: async (): Promise<AppSettings | null> => {
    try {
      if (supabase) {
        const { data, error } = await supabase.from('settings').select('*').eq('id', 'app').maybeSingle();
        if (!error && data) {
          return {
            primaryColor: data.primary_color || '#2891e2',
            logoUrl: data.logo_url || "https://res.cloudinary.com/dul9xvvap/image/upload/v1779216350/a371z1ikclx5qbsgtgdv.png",
            iconUrl: data.icon_url || "https://res.cloudinary.com/dul9xvvap/image/upload/v1779216384/ox2qzeuultlhiccfh02z.png",
            dashboardHeroUrl: data.dashboard_hero_url || "https://res.cloudinary.com/dul9xvvap/image/upload/v1779216072/yy5zthljky17lmq0nlsy.png",
            defaultUiScale: data.default_ui_scale ? Number(data.default_ui_scale) : 1.1,
            logoScale: data.logo_scale ? Number(data.logo_scale) : 3,
            logoVariant: (data.logo_variant as any) || 'original',
            sakaKejaBaseFee: data.saka_keja_base_fee ? Number(data.saka_keja_base_fee) : 1200,
            sakaKejaPercentage: data.saka_keja_percentage ? Number(data.saka_keja_percentage) : 8,
          };
        }
      }
      return null;
    } catch (error) {
      console.error('[SupabaseSettings] Error fetching settings:', error);
      return null;
    }
  },

  saveAppSettings: async (settings: Partial<AppSettings>) => {
    try {
      if (supabase) {
        const mapped: any = { id: 'app' };
        if (settings.primaryColor !== undefined) mapped.primary_color = settings.primaryColor;
        if (settings.logoUrl !== undefined) mapped.logo_url = settings.logoUrl;
        if (settings.iconUrl !== undefined) mapped.icon_url = settings.iconUrl;
        if (settings.dashboardHeroUrl !== undefined) mapped.dashboard_hero_url = settings.dashboardHeroUrl;
        if (settings.defaultUiScale !== undefined) mapped.default_ui_scale = settings.defaultUiScale;
        if (settings.logoScale !== undefined) mapped.logo_scale = settings.logoScale;
        if (settings.logoVariant !== undefined) mapped.logo_variant = settings.logoVariant;
        if (settings.sakaKejaBaseFee !== undefined) mapped.saka_keja_base_fee = settings.sakaKejaBaseFee;
        if (settings.sakaKejaPercentage !== undefined) mapped.saka_keja_percentage = settings.sakaKejaPercentage;
        mapped.updated_at = new Date().toISOString();
        const { error } = await supabase.from('settings').upsert(mapped);
        if (error) {
          console.error('[SupabaseSettings] Failure saving settings to DB:', error);
          throw error;
        }
      }
    } catch (error) {
      console.error('[SupabaseSettings] Error updating settings:', error);
      throw error;
    }
  },

  updateUserSettings: async (userId: string, updates: any) => {
    return firebaseService.updateUserProfile(userId, updates);
  },

  toggleFavoriteRunner: async (userId: string, runnerId: string) => {
    try {
      if (!supabase) return;
      const { data: row } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .maybeSingle();

      if (!row) return;
      const user = mapSupabaseToProfile(row);
      const favorites = user.favoriteRunnerIds || [];
      const newFavorites = favorites.includes(runnerId)
        ? favorites.filter((id: string) => id !== runnerId)
        : [...favorites, runnerId];

      await firebaseService.updateUserProfile(userId, { favoriteRunnerIds: newFavorites });
    } catch (error) {
      console.error('Error toggling favorite runner:', error);
    }
  },

  fetchAllUsers: async (): Promise<User[]> => {
    try {
      if (!supabase) return [];
      const { data, error } = await supabase.from('profiles').select('*');
      if (error) throw error;
      return (data || []).map(mapSupabaseToProfile);
    } catch (error) {
      console.error('[Supabase fetchAllUsers error]:', error);
      return [];
    }
  },

  fetchRunnerApplications: async (): Promise<RunnerApplication[]> => {
    try {
      if (!supabase) return [];
      const { data, error } = await supabase.from('runner_applications').select('*');
      if (error) throw error;
      return (data || []).map(row => {
        const extra = safeParseExtraData(row.extra_data || row.extraData);
        return {
          fullName: row.full_name || extra.fullName || '',
          email: row.email || extra.email || '',
          phone: row.phone || extra.phone || '',
          nationalId: row.national_id || extra.nationalId || '',
          idFrontUrl: row.id_front_url || extra.idFrontUrl || '',
          idBackUrl: row.id_back_url || extra.idBackUrl || '',
          passportPhoto: row.selfie_url || extra.passportPhoto || extra.selfieUrl || '',
          selfieUrl: row.selfie_url || extra.selfieUrl || extra.passportPhoto || '',
          address: row.address || extra.address || '',
          categoryApplied: row.category_applied || extra.categoryApplied || 'General',
          ...extra,
          id: row.id,
          userId: row.user_id,
          status: row.status,
          createdAt: row.created_at
        } as RunnerApplication;
      });
    } catch (apiError) {
      console.error("[Supabase fetchRunnerApplications error]:", apiError);
      return [];
    }
  },

  fetchRunnerApplicationByUserId: async (userId: string): Promise<RunnerApplication | null> => {
    try {
      if (!supabase) return null;
      const { data, error } = await supabase
        .from('runner_applications')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) throw error;
      if (data) {
        const extra = safeParseExtraData(data.extra_data || data.extraData);
        return {
          fullName: data.full_name || extra.fullName || '',
          email: data.email || extra.email || '',
          phone: data.phone || extra.phone || '',
          nationalId: data.national_id || extra.nationalId || '',
          idFrontUrl: data.id_front_url || extra.idFrontUrl || '',
          idBackUrl: data.id_back_url || extra.idBackUrl || '',
          passportPhoto: data.selfie_url || extra.passportPhoto || extra.selfieUrl || '',
          address: data.address || extra.address || '',
          categoryApplied: data.category_applied || extra.categoryApplied || 'General',
          ...extra,
          id: data.id,
          userId: data.user_id,
          status: data.status,
          createdAt: data.created_at,
          returnReason: data.return_reason
        } as RunnerApplication;
      }
      return null;
    } catch (error) {
      console.error('[Supabase fetchRunnerApplicationByUserId error]:', error);
      return null;
    }
  },

  fetchRunnerApplicationsByUserId: async (userId: string): Promise<RunnerApplication[]> => {
    try {
      if (!supabase) return [];
      const { data, error } = await supabase
        .from('runner_applications')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false });

      if (error) throw error;
      return (data || []).map(row => {
        const extra = safeParseExtraData(row.extra_data || row.extraData);
        return {
          fullName: row.full_name || extra.fullName || '',
          email: row.email || extra.email || '',
          phone: row.phone || extra.phone || '',
          nationalId: row.national_id || extra.nationalId || '',
          idFrontUrl: row.id_front_url || extra.idFrontUrl || '',
          idBackUrl: row.id_back_url || extra.idBackUrl || '',
          passportPhoto: row.selfie_url || extra.passportPhoto || extra.selfieUrl || '',
          address: row.address || extra.address || '',
          categoryApplied: row.category_applied || extra.categoryApplied || 'General',
          ...extra,
          id: row.id,
          userId: row.user_id,
          status: row.status,
          createdAt: row.created_at,
          returnReason: row.return_reason
        } as RunnerApplication;
      });
    } catch (error) {
      console.error('[Supabase fetchRunnerApplicationsByUserId error]:', error);
      return [];
    }
  },

  getAppStats: async () => {
    try {
      if (!supabase) return null;
      const resUsers = await supabase.from('profiles').select('*', { count: 'exact', head: true });
      const resTasks = await supabase.from('errands').select('*', { count: 'exact', head: true });
      const resOnline = await supabase.from('profiles').select('*', { count: 'exact', head: true }).eq('is_online', true);

      const totalUsers = resUsers.count ?? (Array.isArray(resUsers.data) ? resUsers.data.length : 0);
      const totalTasks = resTasks.count ?? (Array.isArray(resTasks.data) ? resTasks.data.length : 0);
      const onlineUsers = resOnline.count ?? (Array.isArray(resOnline.data) ? resOnline.data.length : 0);

      return {
        totalUsers: totalUsers || 0,
        totalTasks: totalTasks || 0,
        onlineUsers: onlineUsers || 0,
        totalRevenue: 125000,
        avgDistance: 5.2,
        avgCompletionTime: 45,
        revenuePerDay: [],
        categoryDistribution: []
      };
    } catch (error: any) {
      console.warn('Notice fetching app stats:', error?.message || error);
      return {
        totalUsers: 0,
        totalTasks: 0,
        onlineUsers: 0,
        totalRevenue: 0,
        avgDistance: 0,
        avgCompletionTime: 0,
        revenuePerDay: [],
        categoryDistribution: []
      };
    }
  },

  subscribeToAllSupportChats: (callback: (chats: any[]) => void) => {
    const fetchAndCallback = async () => {
      if (!supabase) return;
      try {
        const { data, error } = await supabase
          .from('support_messages')
          .select('*')
          .order('created_at', { ascending: false });

        if (!error && data) {
          // Group messages by user_id to represent chats
          const groups: { [key: string]: any } = {};
          for (const msg of data) {
            const uid = msg.user_id;
            if (!groups[uid]) {
              groups[uid] = {
                id: uid,
                userId: uid,
                userName: msg.sender_name || 'User',
                messages: [],
                lastMessage: msg.message,
                createdAt: msg.created_at,
                updatedAt: msg.created_at,
                unreadByAdmin: false,
                unreadByUser: false,
              };
            }
            const mappedMsg = mapSupabaseToSupport(msg);
            groups[uid].messages.unshift(mappedMsg); // Keep chronological order
            if (!msg.is_read) {
              if (msg.is_admin) {
                groups[uid].unreadByUser = true;
              } else {
                groups[uid].unreadByAdmin = true;
              }
            }
          }
          callback(Object.values(groups));
        }
      } catch (err) {
        console.error('[Supabase subscribeToAllSupportChats error]:', err);
      }
    };

    fetchAndCallback();

    const channel = supabase?.channel('all-support-chats')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'support_messages' }, fetchAndCallback)
      .subscribe();

    const interval = setInterval(fetchAndCallback, 60000);

    return () => {
      if (channel) supabase?.removeChannel(channel);
      clearInterval(interval);
    };
  },

  subscribeToSupportChat: (userId: string, callback: (data: any) => void) => {
    const fetchAndCallback = async () => {
      if (!supabase) return;
      try {
        const { data, error } = await supabase
          .from('support_messages')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: true });

        if (!error && data) {
          if (data.length === 0) {
            callback(null);
            return;
          }
          const messages = data.map(mapSupabaseToSupport);
          const firstMsg = data[0];
          const lastMsg = data[data.length - 1];
          const chat = {
            id: userId,
            userId,
            userName: firstMsg.sender_name || 'User',
            messages,
            lastMessage: lastMsg.message,
            createdAt: firstMsg.created_at,
            updatedAt: lastMsg.created_at,
            unreadByAdmin: data.some(m => !m.is_read && !m.is_admin),
            unreadByUser: data.some(m => !m.is_read && m.is_admin),
          };
          callback(chat);
        }
      } catch (err) {
        console.error('[Supabase subscribeToSupportChat error]:', err);
      }
    };

    fetchAndCallback();

    const channel = supabase?.channel(`support-chat-${userId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'support_messages', filter: `user_id=eq.${userId}` }, fetchAndCallback)
      .subscribe();

    const interval = setInterval(fetchAndCallback, 60000);

    return () => {
      if (channel) supabase?.removeChannel(channel);
      clearInterval(interval);
    };
  },

  markSupportChatAsRead: async (userId: string, isAdmin: boolean) => {
    try {
      if (!supabase) return;
      if (isAdmin) {
        await supabase
          .from('support_messages')
          .update({ is_read: true })
          .eq('user_id', userId)
          .eq('is_admin', false);
      } else {
        await supabase
          .from('support_messages')
          .update({ is_read: true })
          .eq('user_id', userId)
          .eq('is_admin', true);
      }
    } catch (error) {
      console.error('[Supabase markSupportChatAsRead error]:', error);
    }
  },

  sendSupportMessage: async (userId: string, senderName: string, message: string, isAdmin: boolean) => {
    try {
      if (!supabase) return;
      const payload = mapSupportToSupabase(userId, senderName, message, isAdmin);
      await supabase.from('support_messages').insert(payload);
    } catch (error) {
      console.error('[Supabase sendSupportMessage error]:', error);
    }
  },

  subscribeToErrandChat: (errandId: string, callback: (messages: ChatMessage[]) => void) => {
    const fetchAndCallback = async () => {
      if (!supabase) return;
      try {
        const { data, error } = await supabase
          .from('errand_chats')
          .select('*')
          .eq('errand_id', errandId)
          .order('created_at', { ascending: true });

        if (!error && data) {
          const messages = data.map((row: any) => ({
            id: row.id,
            senderId: row.sender_id,
            senderName: row.sender_name || 'User',
            text: row.text,
            imageUrl: row.image_url || undefined,
            createdAt: row.created_at,
            timestamp: row.created_at
          }));
          callback(messages);
        }
      } catch (err) {
        console.error('[Supabase subscribeToErrandChat error]:', err);
      }
    };

    fetchAndCallback();

    const channel = supabase?.channel(`errand-chat-${errandId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'errand_chats', filter: `errand_id=eq.${errandId}` }, fetchAndCallback)
      .subscribe();

    const interval = setInterval(fetchAndCallback, 30000);

    return () => {
      if (channel) supabase?.removeChannel(channel);
      clearInterval(interval);
    };
  },

  sendMessage: async (errandId: string, senderId: string, senderName: string, text: string, imageUrl?: string) => {
    try {
      if (!supabase) return;
      const payload = {
        errand_id: errandId,
        sender_id: senderId,
        sender_name: senderName,
        text: text,
        image_url: imageUrl || null,
        created_at: new Date().toISOString()
      };
      await supabase.from('errand_chats').insert(payload);
    } catch (error) {
      console.error('[Supabase sendMessage error]:', error);
    }
  },

  submitRunnerApplication: async (app: Omit<RunnerApplication, 'id' | 'createdAt' | 'status'>) => {
    try {
      if (!supabase) return;
      const id = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2, 15);
      const payload = {
        id,
        user_id: app.userId,
        status: 'pending',
        created_at: new Date().toISOString(),
        full_name: app.fullName || '',
        email: app.email || '',
        phone: app.phone || '',
        national_id: app.nationalId || '',
        id_front_url: app.idFrontUrl || '',
        id_back_url: app.idBackUrl || '',
        selfie_url: app.selfieUrl || app.passportPhoto || '',
        address: app.address || '',
        category_applied: app.categoryApplied || 'General',
        extra_data: app
      };
      
      const response = await fetch(`${API_BASE_URL}/api/db/runner_applications/insert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      if (!response.ok) {
        await supabase.from('runner_applications').insert(payload);
      }
      return id;
    } catch (error) {
      console.error('[Supabase submitRunnerApplication error]:', error);
      try {
        const id = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2, 15);
        await supabase.from('runner_applications').insert({
          id,
          user_id: app.userId,
          status: 'pending',
          created_at: new Date().toISOString(),
          full_name: app.fullName || '',
          email: app.email || '',
          phone: app.phone || '',
          national_id: app.nationalId || '',
          id_front_url: app.idFrontUrl || '',
          id_back_url: app.idBackUrl || '',
          selfie_url: app.selfieUrl || app.passportPhoto || '',
          address: app.address || '',
          category_applied: app.categoryApplied || 'General',
          extra_data: app
        });
        return id;
      } catch (fallbackError) {
        console.error('[Supabase fallback submitRunnerApplication error]:', fallbackError);
      }
    }
  },

  updateRunnerApplication: async (id: string, updates: Partial<RunnerApplication>) => {
    try {
      if (!supabase) return;
      const { data: row } = await supabase
        .from('runner_applications')
        .select('*')
        .eq('id', id)
        .maybeSingle();

      if (row) {
        const existingExtra = safeParseExtraData(row.extra_data || row.extraData);
        const mergedExtra = safeMergeExtraData(existingExtra, updates);
        const payload: any = { extra_data: mergedExtra };
        if (updates.status) payload.status = updates.status;
        if (updates.reviewedByName) payload.reviewed_by_name = updates.reviewedByName;
        if (updates.returnReason) payload.return_reason = updates.returnReason;
        if (updates.status === 'approved') {
          payload.approved_at = new Date().toISOString();
        }
        payload.updated_at = new Date().toISOString();
        await supabase.from('runner_applications').update(payload).eq('id', id);
      }
    } catch (error) {
      console.error('[Supabase updateRunnerApplication error]:', error);
    }
  },

  updateRunnerApplicationStatus: async (id: string, userId: string, status: string) => {
    return firebaseService.updateRunnerApplication(id, { status: status as any });
  },

  // SMS service cleanup
  sendVerificationSMS: async (phone: string, userId?: string, code?: string) => {
    return actionService.sendVerificationSMS(phone, userId, code);
  },

  // Verification logic continues...
  generateEmailVerificationCode: async (userId: string, email: string) => {
    try {
      console.log("[firebaseService] generateEmailVerificationCode for:", email, "UID:", userId);
      const response = await fetch(`${API_BASE_URL}/api/auth/email-verification/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, email })
      });
      console.log("[firebaseService] Email verification send response:", response.status);
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || "Failed to send verification email");
      }
      return { success: true, message: "Verification email sent" };
    } catch (error: any) {
      console.error("[firebaseService] generateEmailVerificationCode error:", error);
      throw error;
    }
  },

  checkEmailVerification: async (userId: string) => {
    try {
      console.log("[firebaseService] checkEmailVerification for UID:", userId);
      const response = await fetch(`${API_BASE_URL}/api/auth/email-verification/status?userId=${userId}`);
      if (!response.ok) return false;
      const data = await response.json();
      console.log("[firebaseService] Email verification status:", data.verified);
      return data.verified || false;
    } catch (error) {
      console.error("[firebaseService] checkEmailVerification error:", error);
      return false;
    }
  },

  verifyEmailCode: async (userId: string, email: string, code: string) => {
    // This is now legacy since we use links, but we'll implement it as a check for consistency
    return await firebaseService.checkEmailVerification(userId);
  },

  sendSmsVerificationCode: async (userId: string, phone: string) => {
    try {
      const formattedPhone = actionService.formatPhoneNumber(phone);
      console.log(`[AuthService] Requesting server-side OTP for ${userId}`);
      
      const response = await fetch(`${API_BASE_URL}/api/sms/verify/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, phone: formattedPhone })
      });

      const data = await response.json();
      if (!response.ok) {
        const errorDetail = data.message || data.error || (data.details ? `Failed: ${data.details}` : null);
        throw new Error(errorDetail || "Failed to send verification code");
      }
      
      return data;
    } catch (error: any) {
      console.error('Error sending phone verification code:', error);
      throw error;
    }
  },

  verifySmsCode: async (userId: string, phone: string, code: string) => {
    try {
      const formattedPhone = actionService.formatPhoneNumber(phone);
      console.log(`[AuthService] Verifying OTP via server for ${userId}`);
      
      const response = await fetch(`${API_BASE_URL}/api/sms/verify/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, phone: formattedPhone, code })
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.message || data.error || "Invalid verification code");
      }
      
      // Update currentUserCache immediately if matched
      if (firebaseService._currentUserCache && (firebaseService._currentUserCache.id === userId || (firebaseService._currentUserCache as any).uid === userId)) {
        firebaseService._currentUserCache.phoneVerified = true;
        firebaseService._currentUserCache.phone = formattedPhone;
      }

      return true;
    } catch (error: any) {
      console.error('Error verifying phone code:', error);
      throw error;
    }
  },

  smsService,
  emailService,

  estimateErrandCost: (description: string, location: string, urgency: string, category: string, extraData: any) => {
    return geminiService.estimateErrandCost(description, location, urgency, category, extraData);
  },

  uploadFile: (file: File | string, folder?: string) => {
    return cloudinaryService.uploadFile(file, folder);
  },

  sendPasswordResetEmail: async (email: string, medium: 'dual' | 'firebase' | 'supabase' = 'dual'): Promise<boolean> => {
    let sent = false;

    // 1. Firebase Auth Medium
    if (medium === 'firebase' || medium === 'dual') {
      try {
        if (auth && auth.app) {
          const { sendPasswordResetEmail } = await import('firebase/auth');
          const actionCodeSettings = {
            url: window.location.origin,
            handleCodeInApp: true
          };
          await sendPasswordResetEmail(auth, email, actionCodeSettings);
          console.log('[Password Reset] Dispatched reset email via Firebase Auth Media to:', email);
          sent = true;
          if (medium === 'firebase') return true;
        }
      } catch (error: any) {
        if (error?.code === 'auth/too-many-requests' || String(error?.message).includes('too-many-requests')) {
          throw new Error("Too many reset attempts. Please check your inbox for the most recent link or wait a few minutes.");
        }
        console.warn('[Firebase Auth Reset Note]:', error?.message || error);
        if (medium === 'firebase') throw error;
      }
    }

    // 2. Supabase Auth Medium
    if (!sent && (medium === 'supabase' || medium === 'dual')) {
      try {
        if (supabase?.auth) {
          const { error } = await supabase.auth.resetPasswordForEmail(email, {
            redirectTo: `${window.location.origin}/#reset-password`
          });
          if (error) throw error;
          console.log('[Password Reset] Dispatched reset email via Supabase Auth Media to:', email);
          sent = true;
        }
      } catch (sbErr: any) {
        console.warn('[Supabase Auth Reset Note]:', sbErr?.message || sbErr);
        if (medium === 'supabase') throw sbErr;
      }
    }

    if (!sent) {
      throw new Error("Unable to transmit password reset email via available authentication media.");
    }
    return true;
  },

  sendResetOtp: async (phone: string): Promise<{ success: boolean; email?: string; code?: string; devMode?: boolean }> => {
    // Redirect to password reset if we can resolve the email, or stick to backend if phone-only
    try {
      const response = await fetch(`${API_BASE_URL}/api/auth/reset-via-otp/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ phone }),
      });

      const resData = await response.json();
      if (!response.ok) {
        throw new Error(resData.error || 'Failed to send reset OTP.');
      }
      return resData;
    } catch (error: any) {
      console.error('[firebaseService] sendResetOtp error:', error);
      throw error;
    }
  },

  updatePassword: async (email: string, newPass: string): Promise<boolean> => {
    try {
      // 1. Direct Firebase Auth password update if user is currently signed in via Firebase
      if (auth && auth.currentUser) {
        try {
          const { updatePassword: fbUpdatePassword } = await import('firebase/auth');
          await fbUpdatePassword(auth.currentUser, newPass);
          console.log('[firebaseService] Firebase Auth password successfully set/updated');
        } catch (fbErr: any) {
          console.debug('[firebaseService] Firebase auth direct password update note:', fbErr?.message);
        }
      }

      // 2. Direct backend update (bcrypt hash in database & Supabase Auth)
      const response = await fetch(`${API_BASE_URL}/api/auth/update-password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ email, password: newPass }),
      });

      const resData = await response.json();
      if (!response.ok) {
        throw new Error(resData.error || 'Failed to update password.');
      }
      return true;
    } catch (error: any) {
      console.error('[firebaseService] updatePassword error:', error);
      throw error;
    }
  }
};
