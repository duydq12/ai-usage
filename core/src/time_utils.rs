/// Parse an ISO-8601 UTC timestamp like `2026-12-07T03:25:31Z` or
/// `2026-12-01T15:42:51.932Z` into Unix epoch milliseconds.
pub fn parse_iso8601_ms(s: &str) -> Option<u64> {
    let bytes = s.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: i64 = s.get(5..7)?.parse().ok()?;
    let day: i64 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let min: i64 = s.get(14..16)?.parse().ok()?;
    let sec: i64 = s.get(17..19)?.parse().ok()?;

    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    let mut ms: i64 = 0;
    if bytes.get(19) == Some(&b'.') {
        let rest = &s[20..];
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            let mut padded = digits;
            while padded.len() < 3 {
                padded.push('0');
            }
            ms = padded[..3].parse().unwrap_or(0);
        }
    }

    let days = days_from_civil(year, month, day);
    let total_sec = days * 86_400 + hour * 3_600 + min * 60 + sec;
    if total_sec < 0 {
        return None;
    }
    Some((total_sec as u64) * 1000 + (ms as u64))
}

/// Howard Hinnant's civil-from-days algorithm (days since 1970-01-01).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Compute active time in milliseconds by summing intervals between consecutive
/// sorted timestamps that do not exceed `idle_cap_ms`.
pub fn compute_active_time_ms(timestamps: &mut Vec<u64>, idle_cap_ms: u64) -> u64 {
    if timestamps.len() < 2 {
        return 0;
    }
    timestamps.sort_unstable();
    let mut total: u64 = 0;
    for pair in timestamps.windows(2) {
        let diff = pair[1].saturating_sub(pair[0]);
        if diff > 0 && diff <= idle_cap_ms {
            total += diff;
        }
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_iso8601_and_active_time() {
        let t1 = parse_iso8601_ms("2026-12-07T10:00:00Z").unwrap();
        let t2 = parse_iso8601_ms("2026-12-07T10:01:30.500Z").unwrap();
        let t3 = parse_iso8601_ms("2026-12-07T10:20:00Z").unwrap(); // 18.5m idle gap > 5m
        let t4 = parse_iso8601_ms("2026-12-07T10:22:00Z").unwrap(); // 2m active

        assert_eq!(t2 - t1, 90_500);
        let mut ts = vec![t3, t1, t4, t2];
        let active = compute_active_time_ms(&mut ts, 5 * 60 * 1000);
        assert_eq!(active, 90_500 + 120_000);
    }
}
