-- Atomic burst + sustained + monthly-quota check for one (tenant, route) request.
-- All three keys share the {tenant} hash tag, so the script is valid on Redis Cluster.
--
-- KEYS[1] token bucket hash   {t:<tenant>}:tb:<route>   fields t (tokens), ts (ms)
-- KEYS[2] sliding window hash {t:<tenant>}:sw:<route>   fields ws (window start ms), c (current), p (previous)
-- KEYS[3] monthly quota       {t:<tenant>}:q:<yyyymm>   integer units used
--
-- ARGV[1] cost (units this request consumes)
-- ARGV[2] burst capacity       ARGV[3] refill tokens/sec
-- ARGV[4] sustained limit       ARGV[5] window ms
-- ARGV[6] monthly quota         ARGV[7] ms until quota period ends (TTL + Retry-After)
--
-- Time comes from Redis (TIME), not from the gateway, so replicas with skewed clocks agree.
-- The check is all-or-nothing: a request denied by any limit consumes nothing.
--
-- Returns { allowed(0|1), reason(0 ok|1 burst|2 sustained|3 quota),
--           burst_remaining, sustained_remaining, quota_remaining,
--           retry_after_ms, window_reset_ms }

local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local cost      = tonumber(ARGV[1])
local burst     = tonumber(ARGV[2])
local refill    = tonumber(ARGV[3])
local swLimit   = tonumber(ARGV[4])
local swWin     = tonumber(ARGV[5])
local quota     = tonumber(ARGV[6])
local periodEnd = tonumber(ARGV[7])

-- Token bucket: refill lazily from the last timestamp.
local tb = redis.call('HMGET', KEYS[1], 't', 'ts')
local tokens = tonumber(tb[1])
local ts = tonumber(tb[2])
if tokens == nil or ts == nil then
  tokens = burst
  ts = now
end
local elapsed = now - ts
if elapsed < 0 then elapsed = 0 end
tokens = math.min(burst, tokens + elapsed * refill / 1000)

-- Sliding window counter: previous window weighted by how much of it still overlaps.
local sw = redis.call('HMGET', KEYS[2], 'ws', 'c', 'p')
local curStart = now - (now % swWin)
local ws = tonumber(sw[1])
local c = tonumber(sw[2]) or 0
local p = tonumber(sw[3]) or 0
if ws == nil then
  c = 0; p = 0
elseif ws ~= curStart then
  if curStart - ws == swWin then p = c else p = 0 end
  c = 0
end
local intoWindow = now - curStart
local weight = (swWin - intoWindow) / swWin
local swUsed = p * weight + c

local used = tonumber(redis.call('GET', KEYS[3]) or '0')

local reason = 0
local retry = 0
if used + cost > quota then
  reason = 3
  retry = periodEnd
elseif swUsed + cost > swLimit then
  reason = 2
  if c + cost <= swLimit and p > 0 then
    -- Wait until the previous window's weight has decayed enough.
    local needWeight = (swLimit - c - cost) / p
    retry = math.ceil(swWin * (1 - needWeight) - intoWindow)
  else
    -- The current window alone is full: wait for the next one, where it becomes `p`.
    local nextWeight = 0
    if c > 0 then nextWeight = (swLimit - cost) / c end
    if nextWeight < 0 then nextWeight = 0 end
    retry = math.ceil((swWin - intoWindow) + swWin * (1 - math.min(1, nextWeight)))
  end
elseif tokens < cost then
  reason = 1
  retry = math.ceil((cost - tokens) * 1000 / refill)
end
if retry < 1 and reason ~= 0 then retry = 1 end

if reason == 0 then
  tokens = tokens - cost
  c = c + cost
  swUsed = swUsed + cost
  used = used + cost
  redis.call('HSET', KEYS[1], 't', tostring(tokens), 'ts', now)
  redis.call('PEXPIRE', KEYS[1], math.ceil(burst * 1000 / refill) + 1000)
  redis.call('HSET', KEYS[2], 'ws', curStart, 'c', c, 'p', p)
  redis.call('PEXPIRE', KEYS[2], swWin * 2)
  redis.call('INCRBY', KEYS[3], cost)
  redis.call('PEXPIRE', KEYS[3], periodEnd + 86400000)
end

return {
  reason == 0 and 1 or 0,
  reason,
  math.floor(tokens),
  math.max(0, math.floor(swLimit - swUsed)),
  math.max(0, quota - used),
  retry,
  swWin - intoWindow,
}
