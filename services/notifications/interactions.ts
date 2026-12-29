import { randomUUID } from 'node:crypto';
import { appendInteraction, interactionQuotaAvailable, readInteractionNotice } from '@/repositories/notificationRows';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { persistenceEnabled } from '../persistence/config';
import { ensureSchema, getPool } from '../persistence/db';
import { getUserBySessionToken, readProductData } from '../productStore';
import type { LearnerAnalyticsEvent } from './types';

type Input = {event: LearnerAnalyticsEvent; notificationId?: string; filter?: 'all'|'unread'};
type User = {id:string; locale:string};
type Item = {id:string;userId:string;withdrawnAt?:string|null;templateId?:string|null;broadcastId?:string|null;category?:string|null;language?:string|null;isTest?:boolean};
const names = new Set(['notification_bell_opened','notification_item_clicked','notification_cta_clicked','notification_center_opened','notification_filter_changed']);
const itemNames = new Set(['notification_item_clicked','notification_cta_clicked']);
const buckets = new Map<string,number[]>();
export function resetInteractionRateForTests() { buckets.clear(); }
export function rateAllowed(userId:string,now=Date.now(),limit=30) {
  const hits=(buckets.get(userId)||[]).filter(at=>at>now-60_000);
  if(hits.length>=limit) {buckets.set(userId,hits);return false;}
  hits.push(now);buckets.delete(userId);buckets.set(userId,hits);
  if(buckets.size>10000) buckets.delete(buckets.keys().next().value!);
  return true;
}
function parseInteraction(user:User,input:Input,item?:Item) {
  if (!input || typeof input !== 'object' || Object.keys(input).some(key=>!['event','notificationId','filter'].includes(key)) || !names.has(input.event)) return undefined;
  if (input.event === 'notification_filter_changed' ? input.filter !== 'all' && input.filter !== 'unread' : input.filter !== undefined) return undefined;
  if (input.notificationId !== undefined && (typeof input.notificationId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.notificationId))) return undefined;
  if (itemNames.has(input.event) ? (!item || item.id!==input.notificationId || item.userId!==user.id || !!item.withdrawnAt) : input.notificationId !== undefined) return undefined;
  return {id:randomUUID(),user_id:user.id,event:input.event,notification_id:item?.id || null,template_id:item?.templateId || null,broadcast_id:item?.broadcastId || null,category:item ? item.category || (item.broadcastId ? 'announcement' : 'subscription') : null,language:item?.language || ((user.locale || 'en-GB').toLowerCase().startsWith('zh') ? 'zh':'en'),channel:'in_app',is_test:Boolean(item?.isTest),filter:input.filter || null};
}
export function validateInteraction(user:User,input:Input,item?:Item) {
  const event = parseInteraction(user,input,item);
  if (!event) throw new Error('invalid');
  return event;
}
export async function interactionUser(token: string) {
  if (!token || token.length > 256) return null;
  return getUserBySessionToken(token);
}
export async function recordInteraction(user:User,input:Input) {
  if (!rateAllowed(user.id)) return false;
  if (!persistenceEnabled()) {
    const data=await readProductData();
    const item=input.notificationId ? data.notifications.find(row=>row.id===input.notificationId) : undefined;
    const event=validateInteraction(user,input,item);
    const directory=path.join(process.cwd(),'data','knowledge_system','learning_guide');
    await mkdir(directory,{recursive:true});
    await appendFile(path.join(directory,'notification-interactions.jsonl'),JSON.stringify({...event,occurred_at:new Date().toISOString()})+'\n');
    return true;
  }
  await ensureSchema();
  const client=await getPool().connect();
  try {
    // After waiting on another writer the quota must see its commit, even
    // when the connection defaults to repeatable read.
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await client.query('SELECT pg_advisory_xact_lock(719304, hashtext($1))',[user.id]);
    const direct = parseInteraction(user, input);
    if (!direct && !await interactionQuotaAvailable(client, user.id)) {
      await client.query('ROLLBACK');
      return false;
    }
    // Check quota before item lookup, preserving the response for a throttled
    // malformed request. Standalone events check quota in the insert instead.
    const event = direct ?? validateInteraction(user, input, input.notificationId
      ? await readInteractionNotice(client, input.notificationId, user.id) : undefined);
    const saved = await appendInteraction(client, event);
    await client.query(saved ? 'COMMIT' : 'ROLLBACK');
    return saved;
  } catch(error) {await client.query('ROLLBACK');throw error;} finally {client.release();}
}


/** The scheduled 180-day retention job prunes the independent event table. */
export async function purgeInteractionEvents(now = new Date()) {
  if (!persistenceEnabled()) return 0;
  await ensureSchema();
  const result=await getPool().query("DELETE FROM notification_interaction_events WHERE occurred_at < $1::timestamptz - interval '180 days'",[now.toISOString()]);
  return result.rowCount || 0;
}
