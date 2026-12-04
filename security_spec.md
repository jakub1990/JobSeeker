# JobSeeker Firestore Security Specification (Phase 0)

## 1. Data Invariants
1. **Strict Tenant / PII Isolation**: Every CV (`profile`), job posting (`jobs`), timeline entry (`history`), and import audit (`importLogs`) belongs strictly to a single verified Google-authenticated user (`request.auth.uid == userId && request.auth.token.email_verified == true`).
2. **Identity Integrity**: Every document MUST carry `ownerId == request.auth.uid`, immutable after creation.
3. **Parent Ownership Synchronization (Master Gate)**: A `JobHistoryEntry` under `/users/{userId}/jobs/{jobId}/history/{historyId}` cannot be read via `get` or written unless the parent `/users/{userId}/jobs/{jobId}` exists and is owned by `request.auth.uid`.
4. **Strict Schema & Bounds**: All strings enforce `.size()` limits matching `firebase-blueprint.json`, all arrays enforce `.size()` limits, and all updates use action-specific `affectedKeys().hasOnly(...)`.
5. **Temporal Integrity**: `createdAt` and `updatedAt` must equal `request.time`; `createdAt` is immutable on update.

## 2. "Dirty Dozen" Adversarial Payloads (Must All Return PERMISSION_DENIED)
1. **Unauthenticated read/write**: Any request with `request.auth == null` on `/users/uid1/jobs/job1`.
2. **Unverified email write**: Authenticated user with `email_verified: false` attempting `setDoc` on `/users/uid1/profile/main`.
3. **Cross-user read (`get`)**: User `uid2` reading `/users/uid1/profile/main` (PII leak attempt).
4. **Cross-user `list` query**: User `uid2` querying `/users/uid1/jobs` or omitting `where('ownerId', '==', uid2)`.
5. **Identity Spoofing on create**: User `uid1` creating `/users/uid1/jobs/job1` with `ownerId: "uid2"`.
6. **Shadow / Ghost Field Injection**: User `uid1` creating `/users/uid1/profile/main` with extra field `isAdmin: true`.
7. **Path Variable ID Poisoning**: User `uid1` creating `/users/uid1/jobs/` with ID containing `../` or 200+ characters.
8. **Payload Size Exhaustion (DoW)**: User `uid1` writing `cvText` > 30,000 chars or `description` > 15,000 chars.
9. **Client Timestamp Forgery**: User `uid1` creating a job with client-forged `createdAt: "2020-01-01"` instead of `request.time`.
10. **Immortal Field Mutation**: User `uid1` updating a job's `createdAt` or `ownerId`.
11. **Orphaned History Write**: User `uid1` creating `/users/uid1/jobs/nonexistent/history/h1` when parent job does not exist.
12. **History Tampering / Log Deletion**: User `uid1` attempting `update` or `delete` on `/users/uid1/jobs/job1/history/h1` or `/users/uid1/importLogs/log1`.
