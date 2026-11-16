-- The decision model is gone: nothing reads the pairs of decisions it was shown or its reads of reviews.
DROP INDEX IF EXISTS pairs_by_at;
DROP TABLE IF EXISTS pairs;
DROP INDEX IF EXISTS timeline_reviews_by_at;
DROP TABLE IF EXISTS timeline_reviews;
