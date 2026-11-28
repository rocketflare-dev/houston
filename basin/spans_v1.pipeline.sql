-- spans_v1 stream -> spans_v1_sink (Iceberg table houston.spans_v1). Pass-through: rows are flattened and validated in the Worker.
INSERT INTO spans_v1_sink SELECT * FROM spans_v1
