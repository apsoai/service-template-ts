// Test fixture: a reduced copy of the CLI controller-rest.eta output for a
// Note entity on /notes, with the @apso/crud decorator.
import { Controller } from '@nestjs/common';
import { Crud, CrudController } from '@apso/crud';
import { ApiTags } from '@nestjs/swagger';
import { NoteRest } from './NoteRest.entity';
import { NoteRestService } from './NoteRest.service';

@Crud({
  model: { type: NoteRest },
  validation: false,
  params: {
    id: { field: 'id', type: 'number', primary: true },
  },
  query: {
    limit: 5,
    alwaysPaginate: true,
  },
})
@Controller('notes')
@ApiTags('notes')
export class NoteRestController implements CrudController<NoteRest> {
  constructor(public service: NoteRestService) {}
}
