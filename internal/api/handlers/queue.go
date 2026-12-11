package handlers

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	oapifly "github.com/antimatter-studios/go-oapifly"
	"github.com/rest-mail/rest-mail-server/internal/api/endpoint"
	"github.com/rest-mail/rest-mail-server/internal/api/middleware"
	"github.com/rest-mail/rest-mail-server/internal/db/models"
	"github.com/rest-mail/rest-mail-server/internal/grants"
	apitypes "github.com/rest-mail/rest-mail-server/pkg/apitypes"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type QueueHandler struct {
	db *gorm.DB
}

func NewQueueHandler(db *gorm.DB) *QueueHandler {
	return &QueueHandler{db: db}
}

// queuePageNumber keeps an explicitly empty pagination parameter equivalent to
// omission, as the queue list has always treated it. Other malformed numbers fail binding.
type queuePageNumber int

func (n *queuePageNumber) UnmarshalText(raw []byte) error {
	if len(raw) == 0 {
		*n = 0
		return nil
	}
	value, err := strconv.ParseInt(string(raw), 10, strconv.IntSize)
	if err != nil {
		return err
	}
	*n = queuePageNumber(value)
	return nil
}

type listQueueRequest struct {
	Status    *string          `query:"status" enums:"pending,delivering,deferred,delivered,bounced,expired" message:"must be one of pending, delivering, deferred, delivered, bounced, expired"`
	Domain    string           `query:"domain"`
	Sender    string           `query:"sender"`
	Recipient string           `query:"recipient"`
	Limit     *queuePageNumber `query:"limit"`
	Offset    *queuePageNumber `query:"offset"`
	Scope     *string          `query:"scope" enums:"authorized" description:"Opt in to domain-scoped results. Omit to require installation-wide queue:read, as a bulk-action preview must."`
}

// QueueList preserves the queue's established pagination envelope.
type QueueList struct {
	Items  []QueueEntry `json:"items"`
	Total  int64        `json:"total"`
	Limit  int          `json:"limit"`
	Offset int          `json:"offset"`
}

// queueMetadataColumns are the fields exposed by queue, logs and test snapshots.
const queueMetadataColumns = "id, message_id, sender, recipient, domain, body_type, status, attempts, " +
	"last_attempt, next_attempt, last_error, last_error_code, failure_category, max_retries, created_at, expires_at"

func (h *QueueHandler) listQueue(r *http.Request, in listQueueRequest) (QueueList, error) {
	query, restricted := h.queueRead(r)
	if restricted && in.Scope == nil {
		return QueueList{}, errQueueOutOfScope
	}
	query = query.Order("created_at DESC, id DESC")

	if in.Status != nil {
		query = query.Where("status = ?", *in.Status)
	}
	if domain := in.Domain; domain != "" {
		query = query.Where("domain = ?", domain)
	}
	if sender := in.Sender; sender != "" {
		query = query.Where("sender ILIKE ? ESCAPE '\\'", "%"+escapeLike(sender)+"%")
	}
	if recipient := in.Recipient; recipient != "" {
		query = query.Where("recipient ILIKE ? ESCAPE '\\'", "%"+escapeLike(recipient)+"%")
	}

	limit, offset := 50, 0
	if in.Limit != nil && *in.Limit > 0 && *in.Limit <= 200 {
		limit = int(*in.Limit)
	}
	if in.Offset != nil && *in.Offset >= 0 {
		offset = int(*in.Offset)
	}

	var total int64
	if err := query.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		return QueueList{}, err
	}

	var items []models.OutboundQueue
	if err := query.Select(queueMetadataColumns).Limit(limit).Offset(offset).Find(&items).Error; err != nil {
		return QueueList{}, err
	}

	entries := make([]QueueEntry, len(items))
	for i, item := range items {
		entries[i] = queueEntryOf(item)
	}
	return QueueList{Items: entries, Total: total, Limit: limit, Offset: offset}, nil
}

type queuePath struct {
	ID uint32 `path:"id" minimum:"1" example:"1"`
}

var errQueueNotFound = endpoint.Refuse(http.StatusNotFound, "not_found", "Queue entry not found")
var errQueueOutOfScope = endpoint.Refuse(http.StatusForbidden, "forbidden", "Insufficient permissions")

func (h *QueueHandler) queueRead(r *http.Request) (*gorm.DB, bool) {
	query := h.db.WithContext(r.Context()).Model(&models.OutboundQueue{})
	scopes, restricted := middleware.CapabilityScopes(r, middleware.CapQueueRead)
	if !restricted || slices.Contains(scopes, grants.All) {
		return query, false
	}
	var domains []string
	for _, scope := range scopes {
		if domain, ok := strings.CutPrefix(scope, "domain:"); ok {
			domains = append(domains, domain)
		}
	}
	return query.Where(models.OutboundQueueSendingDomainSQL+" IN ?", domains), true
}

// queueRule is the states an action works on and, for a single entry, its
// refusal of any other. The bulk routes pass over entries in other states.
type queueRule struct {
	from    []string
	refusal error
}

var (
	queueRetry = queueRule{
		from:    []string{"pending", "deferred"},
		refusal: endpoint.Refuse(http.StatusBadRequest, "bad_request", "Only pending or deferred entries can be retried"),
	}
	// A bounce works on mail still in flight. Any other state is final, and
	// "bounced" over it would misreport what happened to the message.
	queueBounce = queueRule{
		from:    []string{"pending", "deferred", "delivering"},
		refusal: endpoint.Refuse(http.StatusBadRequest, "bad_request", "Only pending, deferred or delivering entries can be bounced"),
	}
)

func findQueue(db *gorm.DB, id uint32) (models.OutboundQueue, error) {
	var item models.OutboundQueue
	if err := db.Select(queueMetadataColumns).First(&item, id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return item, errQueueNotFound
		}
		return item, err
	}
	return item, nil
}

func (h *QueueHandler) getQueueEntry(r *http.Request, in queuePath) (QueueEntry, error) {
	query, restricted := h.queueRead(r)
	var item models.OutboundQueue
	err := query.Select(queueMetadataColumns).First(&item, in.ID).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		if restricted {
			return QueueEntry{}, errQueueOutOfScope
		}
		return QueueEntry{}, errQueueNotFound
	}
	if err != nil {
		return QueueEntry{}, err
	}
	return queueEntryOf(item), nil
}

type QueueAction struct {
	Status string `json:"status"`
}

// updateQueue locks the current row before checking the action applies and writing.
// A failed lookup, refusal, update or commit cannot produce a success response.
func (h *QueueHandler) updateQueue(ctx context.Context, id uint32, rule queueRule, values map[string]interface{}) error {
	return h.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		item, err := findQueue(tx.Clauses(clause.Locking{Strength: "UPDATE"}), id)
		if err != nil {
			return err
		}
		if !slices.Contains(rule.from, item.Status) {
			return rule.refusal
		}
		result := tx.Model(&item).Updates(values)
		if result.Error != nil {
			return result.Error
		}
		if result.RowsAffected == 0 {
			return errQueueNotFound
		}
		return nil
	})
}

func (h *QueueHandler) retryQueueEntry(r *http.Request, in queuePath) (QueueAction, error) {
	if err := h.updateQueue(r.Context(), in.ID, queueRetry, map[string]interface{}{"status": "pending", "next_attempt": time.Now()}); err != nil {
		return QueueAction{}, err
	}
	return QueueAction{Status: "retrying"}, nil
}

func (h *QueueHandler) bounceQueueEntry(r *http.Request, in queuePath) (QueueAction, error) {
	if err := h.updateQueue(r.Context(), in.ID, queueBounce, map[string]interface{}{"status": "bounced", "last_error": "manually bounced by admin"}); err != nil {
		return QueueAction{}, err
	}
	return QueueAction{Status: "bounced"}, nil
}

// deleteQueueEntry answers 404 when no entry exists, like other admin deletes.
func (h *QueueHandler) deleteQueueEntry(r *http.Request, in queuePath) (endpoint.Empty, error) {
	result := h.db.WithContext(r.Context()).Delete(&models.OutboundQueue{}, in.ID)
	if result.Error != nil {
		return endpoint.Empty{}, fmt.Errorf("delete queue entry: %w", result.Error)
	}
	if result.RowsAffected == 0 {
		return endpoint.Empty{}, errQueueNotFound
	}
	return endpoint.Empty{}, nil
}

// queueStats returns aggregate statistics for the outbound queue.
// GET /api/v1/admin/queue/stats
func (h *QueueHandler) queueStats(r *http.Request, _ struct{}) (QueueStatistics, error) {
	type statusCount struct {
		Status string `json:"status"`
		Count  int64  `json:"count"`
	}

	var counts []statusCount
	query, _ := h.queueRead(r)
	if err := query.
		Select("status, count(*) as count").
		Group("status").
		Scan(&counts).Error; err != nil {
		return QueueStatistics{}, err
	}

	stats := QueueStatistics{}
	for _, c := range counts {
		stats.Total += c.Count
		switch c.Status {
		case "pending":
			stats.Pending = c.Count
		case "deferred":
			stats.Deferred = c.Count
		case "delivered":
			stats.Delivered = c.Count
		case "bounced":
			stats.Bounced = c.Count
		case "delivering":
			stats.Delivering = c.Count
		case "expired":
			stats.Expired = c.Count
		}
	}

	return stats, nil
}

type bulkQueueRequest struct {
	IDs    []uint `json:"ids,omitempty" maxItems:"1000" message:"max 1000 IDs per request"`
	Filter struct {
		Status    string `json:"status,omitempty"`
		Domain    string `json:"domain,omitempty"`
		Sender    string `json:"sender,omitempty"`
		Recipient string `json:"recipient,omitempty"`
	} `json:"filter,omitempty"`
}

// AnyOf states the rule no one field can: a bulk action selects by nonempty ids or by a
// filter, an empty filter included (go-oapifly#68). The binder refuses a body meeting
// neither with 422, before queue access.
func (bulkQueueRequest) AnyOf() oapifly.AnyOfRule {
	return oapifly.AnyOfRule{
		Alternatives: []oapifly.Alternative{
			{Required: []string{"ids"}, Fields: map[string]string{"ids": `minItems:"1"`}},
			{Required: []string{"filter"}},
		},
		Field:   "ids",
		Message: "ids or filter required",
	}
}

func (h *QueueHandler) buildBulkQuery(ctx context.Context, req bulkQueueRequest) *gorm.DB {
	query := h.db.WithContext(ctx).Model(&models.OutboundQueue{})
	if len(req.IDs) > 0 {
		return query.Where("id IN ?", req.IDs)
	}
	if req.Filter.Status != "" {
		query = query.Where("status = ?", req.Filter.Status)
	}
	if req.Filter.Domain != "" {
		query = query.Where("domain = ?", req.Filter.Domain)
	}
	if req.Filter.Sender != "" {
		query = query.Where("sender ILIKE ? ESCAPE '\\'", "%"+escapeLike(req.Filter.Sender)+"%")
	}
	if req.Filter.Recipient != "" {
		query = query.Where("recipient ILIKE ? ESCAPE '\\'", "%"+escapeLike(req.Filter.Recipient)+"%")
	}
	return query
}

// bulkRetry forces immediate retry for multiple queue entries.
// POST /api/v1/admin/queue/bulk-retry
func (h *QueueHandler) bulkRetry(r *http.Request, req bulkQueueRequest) (BulkQueueResult, error) {
	result := h.buildBulkQuery(r.Context(), req).
		Where("status IN ?", queueRetry.from).
		Updates(map[string]interface{}{
			"status":       "pending",
			"next_attempt": time.Now(),
		})

	if result.Error != nil {
		return BulkQueueResult{}, result.Error
	}
	return BulkQueueResult{Affected: result.RowsAffected}, nil
}

// bulkBounce forces a bounce for multiple queue entries.
// POST /api/v1/admin/queue/bulk-bounce
func (h *QueueHandler) bulkBounce(r *http.Request, req bulkQueueRequest) (BulkQueueResult, error) {
	// Only bounce mail that is still in flight. Without this guard a bulk bounce
	// by filter would also flip already-delivered (or expired/bounced) rows to
	// "bounced", corrupting their final state.
	result := h.buildBulkQuery(r.Context(), req).
		Where("status IN ?", queueBounce.from).
		Updates(map[string]interface{}{
			"status":     "bounced",
			"last_error": "manually bounced by admin (bulk)",
		})

	if result.Error != nil {
		return BulkQueueResult{}, result.Error
	}
	return BulkQueueResult{Affected: result.RowsAffected}, nil
}

// bulkDelete removes multiple queue entries.
// DELETE /api/v1/admin/queue/bulk-delete
func (h *QueueHandler) bulkDelete(r *http.Request, req bulkQueueRequest) (BulkQueueResult, error) {
	query := h.buildBulkQuery(r.Context(), req)
	// An empty filter has no conditions, so it selects every entry, as the
	// description says and as retry and bounce read it. GORM refuses a delete
	// with no WHERE clause unless it is told the whole table is meant.
	if f := req.Filter; len(req.IDs) == 0 && f.Status == "" && f.Domain == "" && f.Sender == "" && f.Recipient == "" {
		query = query.Session(&gorm.Session{AllowGlobalUpdate: true})
	}

	result := query.Delete(&models.OutboundQueue{})

	if result.Error != nil {
		return BulkQueueResult{}, result.Error
	}
	return BulkQueueResult{Affected: result.RowsAffected}, nil
}

type QueueEntry struct {
	ID        uint   `json:"id"`
	MessageID *uint  `json:"message_id"`
	Sender    string `json:"sender"`
	Recipient string `json:"recipient"`
	Domain    string `json:"domain"` // destination domain for MX lookup
	// BodyType is the SMTP BODY= parameter declared for this message at submission
	// (7BIT, 8BITMIME, or BINARYMIME; empty when the client declared none). The
	// outbound worker consults it so it never relays 8-bit content to a next hop
	// that does not advertise 8BITMIME (RFC 6152 §3).
	BodyType string `json:"body_type"`
	Status   string `json:"status" enums:"pending,delivering,deferred,delivered,bounced,expired"`
	// Status values: pending, delivering, deferred, delivered, bounced, expired
	Attempts      int        `json:"attempts"`
	LastAttempt   *time.Time `json:"last_attempt"`
	NextAttempt   time.Time  `json:"next_attempt"`
	LastError     string     `json:"last_error"`
	LastErrorCode int        `json:"last_error_code"`
	// FailureCategory is what kind of failure the last attempt was, classified
	// from the remote's reply (queue.ClassifyFailure); empty until an attempt
	// fails. It decides how the message is retried, and whether at all.
	FailureCategory string    `json:"failure_category" enums:",bad_mailbox,bad_domain,policy,other_permanent,mailbox_full,greylisted,rate_limited,connection,tls,dns,other_transient"`
	MaxRetries      int       `json:"max_retries"`
	CreatedAt       time.Time `json:"created_at"`
	ExpiresAt       time.Time `json:"expires_at"`
}

func queueEntryOf(q models.OutboundQueue) QueueEntry {
	return QueueEntry{
		ID: q.ID, MessageID: q.MessageID, Sender: q.Sender, Recipient: q.Recipient,
		Domain: q.Domain, BodyType: q.BodyType, Status: q.Status, Attempts: q.Attempts,
		LastAttempt: q.LastAttempt, NextAttempt: q.NextAttempt, LastError: q.LastError,
		LastErrorCode: q.LastErrorCode, FailureCategory: string(q.FailureCategory),
		MaxRetries: q.MaxRetries, CreatedAt: q.CreatedAt, ExpiresAt: q.ExpiresAt,
	}
}

// QueueStatistics always includes the four original counters and total. Delivering
// and expired appear only when present, preserving the production JSON shape.
type QueueStatistics = apitypes.QueueStatistics

type BulkQueueResult struct {
	Affected int64 `json:"affected"`
}

type QueueRouteChecks struct {
	Read endpoint.Middleware
	At   func(string) endpoint.Middleware
}

const bulkQueueDescription = "Select entries by nonempty IDs (which take precedence) or by an explicit filter object. An empty filter object selects all entries subject to the action's status eligibility. A supplied filter must never be null, even with IDs; null is refused with 422 before queue access. Database work follows the HTTP request context, including cancellation and deadlines."
const queueReadDescription = "A domain-scoped queue reader sees only entries belonging to its authorized sending domains, not the destination domains. Mailbox scopes do not grant access to queue entries. Queue mutations require installation-wide queue:manage. Database work follows the HTTP request context, including cancellation and deadlines."

func (h *QueueHandler) Register(rs endpoint.Routes, checks QueueRouteChecks) {
	tags := []string{"Admin: Queue"}
	endpoint.Register(rs, endpoint.Operation{Method: http.MethodGet, Path: "/api/v1/admin/queue",
		OperationID: "listQueue", Summary: "List outbound queue entries", Description: queueReadDescription + " Set scope=authorized for scoped reads; omission requires installation-wide queue:read so bulk-action previews cannot undercount. Scope and filters apply before counting and pagination. Entries are ordered newest first with ID breaking ties.", Tags: tags, Middleware: []endpoint.Middleware{checks.Read}}, h.listQueue)
	endpoint.Register(rs, endpoint.Operation{Method: http.MethodGet, Path: "/api/v1/admin/queue/stats",
		OperationID: "getQueueStats", Summary: "Get queue status counts", Description: queueReadDescription + " Counts include only visible entries.", Tags: tags, Middleware: []endpoint.Middleware{checks.Read}}, h.queueStats)
	endpoint.Register(rs, endpoint.Operation{Method: http.MethodPost, Path: "/api/v1/admin/queue/bulk-retry",
		OperationID: "bulkRetryQueue", Summary: "Retry multiple queue entries", Description: bulkQueueDescription, Tags: tags, Middleware: []endpoint.Middleware{checks.At(middleware.CapQueueManage)}}, h.bulkRetry)
	endpoint.Register(rs, endpoint.Operation{Method: http.MethodPost, Path: "/api/v1/admin/queue/bulk-bounce",
		OperationID: "bulkBounceQueue", Summary: "Bounce multiple queue entries", Description: bulkQueueDescription, Tags: tags, Middleware: []endpoint.Middleware{checks.At(middleware.CapQueueManage)}}, h.bulkBounce)
	endpoint.Register(rs, endpoint.Operation{Method: http.MethodDelete, Path: "/api/v1/admin/queue/bulk-delete",
		OperationID: "bulkDeleteQueue", Summary: "Delete multiple queue entries", Description: bulkQueueDescription, Tags: tags, Middleware: []endpoint.Middleware{checks.At(middleware.CapQueueManage)}}, h.bulkDelete)
	endpoint.Register(rs, endpoint.Operation{Method: http.MethodGet, Path: "/api/v1/admin/queue/{id}",
		OperationID: "getQueueEntry", Summary: "Get a single queue entry", Description: queueReadDescription + " Scoped readers receive 403 forbidden for both missing and out-of-scope IDs; installation-wide readers receive 404 not_found for missing IDs.", Tags: tags, Errors: []int{http.StatusNotFound}, Middleware: []endpoint.Middleware{checks.Read}}, h.getQueueEntry)
	endpoint.Register(rs, endpoint.Operation{Method: http.MethodPost, Path: "/api/v1/admin/queue/{id}/retry",
		OperationID: "retryQueueEntry", Summary: "Retry a single queue entry", Description: "Database work follows the HTTP request context, including cancellation and deadlines. The entry is locked in one transaction before eligibility is checked and the update is written; lookup, update or commit failures cannot return success.", Tags: tags, Errors: []int{http.StatusNotFound, http.StatusBadRequest}, Middleware: []endpoint.Middleware{checks.At(middleware.CapQueueManage)}}, h.retryQueueEntry)
	endpoint.Register(rs, endpoint.Operation{Method: http.MethodPost, Path: "/api/v1/admin/queue/{id}/bounce",
		OperationID: "bounceQueueEntry", Summary: "Bounce a single queue entry", Description: "Only a pending, deferred or delivering entry can be bounced, as with the bulk route; any other state is refused with 400 bad_request and the entry is left as it was. Database work follows the HTTP request context, including cancellation and deadlines. The entry is locked in one transaction before eligibility is checked and the update is written; lookup, update or commit failures cannot return success. A delivering entry's attempt already in flight is not stopped. If it delivers, the entry ends delivered, since the receiver has the message; if it fails, the entry stays bounced, and that attempt records no outcome, suppression or delivery status notification of its own.", Tags: tags, Errors: []int{http.StatusNotFound, http.StatusBadRequest}, Middleware: []endpoint.Middleware{checks.At(middleware.CapQueueManage)}}, h.bounceQueueEntry)
	endpoint.Register(rs, endpoint.Operation{Method: http.MethodDelete, Path: "/api/v1/admin/queue/{id}",
		OperationID: "deleteQueueEntry", Summary: "Delete a queue entry", Description: "Answers 404 not_found when the ID does not exist. Database work follows the HTTP request context, including cancellation and deadlines.", Tags: tags, Status: http.StatusNoContent, Errors: []int{http.StatusNotFound}, Middleware: []endpoint.Middleware{checks.At(middleware.CapQueueManage)}}, h.deleteQueueEntry)
}
