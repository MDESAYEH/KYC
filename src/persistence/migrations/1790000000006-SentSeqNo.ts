import { MigrationInterface, QueryRunner, TableColumn } from 'typeorm';

/**
 * B5: the SEQ_NO of the last revision that went to REIS (set when the case is marked SUBMITTED_TO_REIS). An amendment
 * counts the previous revision in revision_count unless that revision failed validation AND never went to REIS, so a
 * revision whose retry failed validation after an uncertain delivery is still counted.
 *
 * Existing rows are back-filled CONSERVATIVELY with seq_no (assumed sent), except a VALIDATION_FAILED case without
 * customer_no: the code attaches the CIF before it marks a case SUBMITTED_TO_REIS, so such a case was never sent
 * (a case stored by a validation failure before the fixes of 01/12/2026).
 */
export class SentSeqNo1790000000006 implements MigrationInterface {
  name = 'SentSeqNo1790000000006';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.addColumn(
      'kyc_case',
      new TableColumn({ name: 'sent_seq_no', type: 'integer', isNullable: true }),
    );
    await queryRunner.query(
      "UPDATE kyc_case SET sent_seq_no = seq_no WHERE NOT (internal_request_status = 'VALIDATION_FAILED' " +
        'AND customer_no IS NULL)',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropColumn('kyc_case', 'sent_seq_no');
  }
}
