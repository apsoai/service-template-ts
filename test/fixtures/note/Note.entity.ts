import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** Test fixture entity for the GraphQL module in the shape the CLI generates. */
@Entity('note')
export class Note {
  @PrimaryGeneratedColumn()
  id: number;

  @Index({ unique: true })
  @Column({ type: 'text' })
  title: string;
}
