# BolKhata Live — Firestore Security Specification (Phase 0)

## 1. Data Invariants
1. **Strict Ownership Isolation**: Every document across `customers`, `inventory`, `transactions`, `approvals`, `restocks`, `sentiment_logs`, `agent_traces`, `voice_transcripts`, `receipts`, `notifications`, `deliveries`, and `complaints` MUST have `ownerId == request.auth.uid`, verified email (`request.auth.token.email_verified == true`), and immutable `ownerId` / `createdAt`.
2. **PII Protection**: `customers`, `receipts`, `notifications`, `deliveries`, and `complaints` documents contain store/trader names, phones, and order records; `get` and `list` queries are strictly locked to `resource.data.ownerId == request.auth.uid`.
3. **Referential Integrity**: On `transactions`, `approvals`, `receipts`, and `notifications` creation, the referenced `customer_id` document must exist and belong to `request.auth.uid`.
4. **Terminal State Locking**: Once an `approvals` document transitions from `PENDING` to `APPROVED` or `REJECTED`, it cannot be mutated again. Once a `transactions` document is created as a `REVERSAL` entry, it can never be mutated or undone; legacy `UNDONE` entries cannot be reverted. Once a `receipts` document is `VOIDED`, it cannot be mutated again. Once a `notifications` document leaves `DISPATCHED` (`DELIVERED` or `FAILED`), it cannot be mutated again. Once a `complaints` document transitions to `RESOLVED`, it cannot be mutated again.
5. **Temporal Integrity & Bounded Payloads**: `createdAt` and `updatedAt` must equal `request.time`. All strings, arrays (`aliases.size() <= 10`), and document IDs (`^[a-zA-Z0-9_\-]+$`, max 128 chars) are strictly bounded.
6. **Daily Log Retention Cleanup**: `voice_transcripts` and `agent_traces` remain immutable (`allow update: if false`) and allow `delete` strictly for the verified owner (`isValidId(id) && isOwnerOfExisting()`) so previous days' logs are automatically purged at daily rollover while financial/ledger collections remain strictly non-deletable.

## 2. The "Dirty Dozen" + Operational Adversarial Payloads
1. **Unauthenticated Customer Read**: `get /customers/cust_1` with `auth == null` -> `PERMISSION_DENIED`.
2. **Cross-Tenant List Scraping**: `list /customers` without `where('ownerId', '==', uid)` or querying another user's `ownerId` -> `PERMISSION_DENIED`.
3. **Email Unverified Spoof**: Create customer with valid `uid` but `email_verified: false` -> `PERMISSION_DENIED`.
4. **Owner Spoofing on Create**: Create `transactions` with `ownerId: 'victim_uid'` -> `PERMISSION_DENIED`.
5. **Shadow / Ghost Field Injection**: Create `customers` with extra field `isAdminBypass: true` -> `PERMISSION_DENIED`.
6. **ID Poisoning Attack**: Create `inventory` with 500-char ID or invalid characters `../../evil` -> `PERMISSION_DENIED`.
7. **Unbounded Array Bomb**: Create `inventory` with `aliases` containing 25 elements or non-string element -> `PERMISSION_DENIED`.
8. **Timestamp Forgery**: Create `transactions` with backdated `createdAt` instead of `request.time` -> `PERMISSION_DENIED`.
9. **Approval Terminal State Tampering**: Update an `APPROVED` approval document back to `PENDING` -> `PERMISSION_DENIED`.
10. **Transaction Amount Poisoning**: Update `transactions` `total_amount` after creation (only `status` and `updatedAt` may change for legacy `COMPLETED -> UNDONE` on non-reversals) -> `PERMISSION_DENIED`.
11. **Orphaned Transaction Creation**: Create `transactions` referencing non-existent `customer_id` -> `PERMISSION_DENIED`.
12. **Customer Owner Hijack on Update**: Update `customers` attempting to modify `ownerId` or `createdAt` -> `PERMISSION_DENIED`.
13. **Cross-Tenant Receipt Forgery**: Create `/receipts/{id}` referencing another owner's `customer_id` or tampering with `total_amount` on update -> `PERMISSION_DENIED`.
14. **Notification Message Tampering**: Update `/notifications/{id}` modifying `message` or `customer_phone` after dispatch (only `status` and `updatedAt` from `DISPATCHED` -> `DELIVERED|FAILED` allowed) -> `PERMISSION_DENIED`.
15. **Delivery Owner/Order Tampering**: Update `/deliveries/{id}` modifying `customer_name` or `ownerId` (only `status`, `note`, `updatedAt` allowed) -> `PERMISSION_DENIED`.
16. **Resolved Complaint Re-Opening Tampering**: Update a `RESOLVED` `/complaints/{id}` document back to `OPEN` -> `PERMISSION_DENIED`.
17. **Cross-Tenant Log Deletion Attack**: Attempt to `delete` another owner's `/voice_transcripts/{id}` or `/agent_traces/{id}` document -> `PERMISSION_DENIED`.
18. **Reversal Audit Entry Tampering**: Create a `REVERSAL` without `reversed_tx_id`/`reversed_tx_type`, attach `reversed_tx_id` to a non-reversal, or attempt to update/undo a `REVERSAL` entry -> `PERMISSION_DENIED`.
