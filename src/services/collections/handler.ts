import { HttpRequest, HttpResponse } from '@/http';
import {
  addCollectionItem,
  createCollection,
  deleteCollection,
  listCollections,
  removeCollectionItem,
} from '@/lib/profile-features';
import { withParentalControls } from '@/lib/parental-controls';
import { requestParentalProfile } from '@/lib/parental-runtime';

function activeProfileId(request: HttpRequest, bodyUserId?: unknown): string {
  const pinned = requestParentalProfile();
  if (pinned?.id) return pinned.historyUserId || pinned.id;
  if (typeof bodyUserId === 'string' && bodyUserId.trim()) return bodyUserId.trim();
  return request.nextUrl.searchParams.get('userId') || request.cookies.get('homeflix_profile_id')?.value || 'default';
}

async function handleGET(request: HttpRequest) {
  const profileId = activeProfileId(request);
  return HttpResponse.json({ collections: listCollections(profileId) });
}

async function handlePOST(request: HttpRequest) {
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  const profileId = activeProfileId(request, body.userId);
  const action = typeof body.action === 'string' ? body.action : 'create';
  if (action === 'addItem') {
    const collectionId = typeof body.collectionId === 'string' ? body.collectionId : '';
    const itemId = typeof body.itemId === 'string' ? body.itemId : '';
    if (!collectionId || !itemId) return HttpResponse.json({ error: 'collectionId and itemId are required' }, { status: 400 });
    const ok = addCollectionItem(profileId, collectionId, itemId);
    return HttpResponse.json({ success: ok, collections: listCollections(profileId) });
  }
  if (action === 'removeItem') {
    const collectionId = typeof body.collectionId === 'string' ? body.collectionId : '';
    const itemId = typeof body.itemId === 'string' ? body.itemId : '';
    if (!collectionId || !itemId) return HttpResponse.json({ error: 'collectionId and itemId are required' }, { status: 400 });
    const ok = removeCollectionItem(profileId, collectionId, itemId);
    return HttpResponse.json({ success: ok, collections: listCollections(profileId) });
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return HttpResponse.json({ error: 'Collection name is required' }, { status: 400 });
  const description = typeof body.description === 'string' ? body.description : undefined;
  const isShared = Boolean(body.isShared);
  const collection = createCollection(profileId, name, description, isShared);
  return HttpResponse.json({ success: true, collection, collections: listCollections(profileId) });
}

async function handleDELETE(request: HttpRequest) {
  const profileId = activeProfileId(request);
  const collectionId = new URL(request.url).searchParams.get('id') || '';
  if (!collectionId) return HttpResponse.json({ error: 'id is required' }, { status: 400 });
  const deleted = deleteCollection(profileId, collectionId);
  return HttpResponse.json({ success: deleted, collections: listCollections(profileId) });
}

export const GET = withParentalControls(handleGET);
export const POST = withParentalControls(handlePOST);
export const DELETE = withParentalControls(handleDELETE);
