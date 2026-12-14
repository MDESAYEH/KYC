import { MigrationInterface, QueryRunner, Table, TableIndex } from 'typeorm';

/** Accounts opened from OBDX that the adapter authorized, with their NAD / SMS follow-up (no personal data). */
export class ObdxAccount1790000000007 implements MigrationInterface {
  name = 'ObdxAccount1790000000007';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.createTable(
      new Table({
        name: 'obdx_account',
        columns: [
          { name: 'account_key', type: 'varchar', length: '60', isPrimary: true },
          { name: 'branch', type: 'varchar', length: '10', isNullable: false },
          { name: 'account', type: 'varchar', length: '40', isNullable: false },
          { name: 'customer_no', type: 'varchar', length: '40', isNullable: false },
          { name: 'authorized_at', type: 'datetime', isNullable: false },
          {
            name: 'nad_status',
            type: 'varchar',
            length: '20',
            isNullable: false,
            default: "'PENDING'",
          },
          { name: 'nad_attempts', type: 'integer', isNullable: false, default: 0 },
          { name: 'nad_next_at', type: 'datetime', isNullable: true },
          { name: 'nad_error', type: 'varchar', length: '200', isNullable: true },
          { name: 'nad_at', type: 'datetime', isNullable: true },
          {
            name: 'sms_status',
            type: 'varchar',
            length: '20',
            isNullable: false,
            default: "'NOT_SENT'",
          },
          { name: 'created_at', type: 'datetime', isNullable: false, default: "datetime('now')" },
          { name: 'updated_at', type: 'datetime', isNullable: false, default: "datetime('now')" },
        ],
      }),
    );
    await queryRunner.createIndex(
      'obdx_account',
      new TableIndex({
        name: 'ix_obdx_account_nad_due',
        columnNames: ['nad_status', 'nad_next_at'],
      }),
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropTable('obdx_account');
  }
}
